import { CoreError } from '../core-error.ts';
import { emitDispatchDeferred, modelProblem, runFailure } from './execution-failure.ts';
import type { RunFailure } from '../observability/run-failure.ts';
import { SUBSCRIPTION_BUSY } from './recovery-window.ts';
import { ModelRouteUnavailableError, providerSetupRequired } from '../config/installation-model-access.ts';
import { retiredPlan } from '../config/retired-model.ts';
import {
  AgentRunError,
  init,
  type AgentInstanceHandle,
  type AgentReply,
  type DispatchReceipt,
} from '@flue/runtime';
import * as v from 'valibot';

import {
  parseRoutineExecutionInitialData,
  ROUTINE_RESULT_DATA_NAME,
  type RoutineExecutionInitialData,
} from '../agents/routine-execution-data.ts';
import { RoutineModelResultSchema, routinePostNumbers } from '../agents/routine-result.ts';
import {
  compileAgentRunPlan,
  resolveAgentRunPlan,
  resolveCodingWorkspaceDecision,
  type AgentRunPlanParts,
} from '../agents/run-plan-resolution.ts';
import {
  canonicalRuntimeModel,
  freezeRuntimeModelRoute,
  resolveRuntimeModel,
  safeRuntimeModelRouteEvidence,
  type ProviderAuthRoute,
} from '../config/runtime-model.ts';
import {
  installationRefusesWork,
  InstallationNotAdmittedError,
  isInstallationRefusal,
} from '../config/installation-admission.ts';
import { errorChainIncludes } from '../config/error-chain.ts';
import { monthlyHoursFromMessage, monthlyHoursText } from '../slack/agent-failure.ts';
import { isCredentialKeyringUnavailable } from '../slack/credential-keyring.ts';
import type { NormalizedSlackTurn } from '../slack/types.ts';
import { resolveModelCredentialAttribution } from '../config/model-credential-refs.ts';
import { dailyLimitOf, isCreditsExhausted, outOfUsageOf, postRunFee } from '../config/platform-funding.ts';
import { qualifiesAsTask } from '../usage/run-fees.ts';
import {
  creditBackFailedRun,
  creditBackReason,
  hostedRun,
  planFunding,
  withCreditedBack,
} from '../usage/run-settlement.ts';
import type { ModelRoleReader } from '../config/model-policy.ts';
import type { EffectiveSlackConfig } from '../config/effective-config.ts';
import type { ResolvedAssignment } from '../config/types.ts';
import { loadModelCatalog } from '../model-catalog/index.ts';
import type { SettingsStore } from '../config/settings-store.ts';
import { runGrantsWebsiteLogins } from '../browser/capability.ts';
import {
  getConfigStore,
  getSettingsStore,
  getUsageStore,
  getWorkStore,
  type PlatformEnv,
} from '../config/state-backend.ts';
import { sandboxBindingInstalled } from '../sandbox/select.ts';
import {
  CHICKPEA_RESPONSE_METADATA_KEY,
  type ChickpeaResponseMetadata,
} from '../usage/response-metadata.ts';
import {
  recordRoutineTerminalWithoutRecorder,
  RoutineUsageRecorder,
  type UsagePersistenceEvent,
  usageRuntimeRecordingEnabled,
} from '../usage/runtime-recorder.ts';
import { opaqueId } from '../work/admission.ts';
import {
  installationOwnershipOf,
  scopedObjectName,
  type InstallationOwnership,
} from '../config/installation-scope.ts';
import { createWorkExecutionLifecycle } from '../work/executor.ts';
import { shadowRunExecutionId, type ShadowWorkLifecycle } from '../work/lifecycle.ts';
import type { RunExecutionRecord, RunId } from '../work/types.ts';
import type { WorkStore } from '../work/types.ts';
import type { RunStepsSummary, UsageStore } from '../usage/types.ts';
import type { RoutineThreadRecord } from './delivery.ts';
import type { RoutineReadBack } from './day-post.ts';
import type { IncidentStage, RoutineObservation } from './recovery.ts';
import { TASK_LIMITS } from './task-limit.ts';
import type { RoutineSideEffectTracker } from './side-effects.ts';
import {
  CREDITS_EXHAUSTED_TEXT,
  dailyLimitText,
  SANDBOX_UNAVAILABLE_FALLBACK_NOTICE,
} from '../slack/web-client-presenter.ts';
import {
  normalizeRoutineModelResult,
  prepareRoutineMemoryLease,
  prepareRoutinePrompt,
  routineTurn,
  type PreparedRoutinePrompt,
} from './prompt.ts';
import {
  ROUTINE_SCHEDULE_SIGNAL_TYPE,
  routineOccurrenceRunKey,
  routineSpeakerSettingKey,
  serializeRoutineSpeaker,
} from './schedule-signal.ts';
import { EVENT_RUN_LEDGER_INPUT, eventRunParts } from './event-run.ts';
import { routinePlanInstructions } from './plan-instructions.ts';
import type { RoutineEventContent } from './event-types.ts';
import type { RoutinePrincipalAttributes } from './principal-attributes.ts';
import {
  parseSlackArtifactReceipts,
  SLACK_ARTIFACT_RECEIPTS_DATA_NAME,
  type SlackArtifactReceipt,
} from '../slack/artifact-receipts.ts';
import {
  resolveRoutineRuntimeAccess,
  RoutineAgentAppUnavailableError,
  RoutineRuntimeError,
  type RoutineRuntimeAccess,
} from './runtime.ts';
import { markRoutineAuthorityNeedsAttention } from './agent-authority.ts';
import {
  slackRunReviewConversation,
  startRunReview,
  type RunReviewEnding,
  type RunReviewSession,
} from '../review/capture.ts';
import type { RunReviewOutcome } from '../review/record.ts';
import {
  emitRoutinePersistenceTelemetry,
  type RoutinePersistenceSummary,
  type RoutinePersistenceTelemetrySink,
} from './telemetry.ts';
import type {
  RoutineAdmissionAttempt,
  RoutineAgentDispatchEnvelope,
  RoutineAgentDispatchEnvelopeV2,
  RoutineAgentReceiptV1,
  RoutineAgentSettlementV1,
  RoutineAgentUsageV1,
  RoutineDefinition,
  RoutineFailureClass,
  RoutineRun,
  RoutineStore,
} from './types.ts';
import type { ProductTelemetryCapture } from '../telemetry/client.ts';

export type RoutineExecutionOutcome = 'completed' | 'resumable' | 'superseded';

interface RoutineExecutionDependencies {
  resolveAccess?: typeof resolveRoutineRuntimeAccess;
  resolveModel?: typeof resolveRuntimeModel;
  preparePrompt?: typeof prepareRoutinePrompt;
  /** The memory delivery lease of a run that reattached without building its prompt. */
  prepareMemoryLease?: typeof prepareRoutineMemoryLease;
  /** This observer's lease owner; production mints one per attempt. */
  observerId?: string;
  /** Focused seam: whether the Agent's coding workspace is configured, before the live binding check. */
  codingWorkspaceConfigured?: (
    assignment: RoutineRuntimeAccess['config'],
    env: PlatformEnv | undefined,
  ) => Promise<boolean>;
  resolveWorkspaceDecision?: typeof resolveCodingWorkspaceDecision;
  sandboxInstalled?: typeof sandboxBindingInstalled;
  resolveCredential?: typeof resolveModelCredentialAttribution;
  handle?: AgentInstanceHandle;
  now?: () => number;
  /** The waits between a run's posts and before a rate-limited retry; production sleeps. */
  sleep?: (delayMs: number) => Promise<void>;
  usageRecordingEnabled?: boolean;
  usageStore?: UsageStore;
  settingsStore?: SettingsStore;
  /** Role authority for the image capability; production reads the config store. */
  modelRoleReader?: ModelRoleReader;
  workStore?: WorkStore;
  persistenceTelemetrySink?: RoutinePersistenceTelemetrySink;
  productTelemetry?: ProductTelemetryCapture;
  loadCatalog?: typeof loadModelCatalog;
  /** Where a run's posts go as the Agent's own messages; production writes the config store. */
  threadRecord?: RoutineThreadRecord;
}

export interface PreparedExecution {
  env: PlatformEnv;
  store: RoutineStore;
  run: RoutineRun;
  routine: RoutineDefinition;
  access: RoutineRuntimeAccess;
  /** Built only when this attempt dispatched the run; a reattached run keeps its frozen envelope. */
  prompt: PreparedRoutinePrompt | undefined;
  turn: NormalizedSlackTurn;
  settings: SettingsStore;
  clock: () => number;
  sleep?: (delayMs: number) => Promise<void>;
  /** The memory delivery lease against `access`, for a run without its prompt. */
  prepareMemoryLease(access: RoutineRuntimeAccess): Promise<() => Promise<boolean>>;
  envelope: RoutineAgentDispatchEnvelope;
  receipt: RoutineAgentReceiptV1 | null;
  usageRecorder?: RoutineUsageRecorder;
  workLifecycle?: ShadowWorkLifecycle;
  persistence: RoutinePersistenceTracker;
  sandboxUnavailableFallback: boolean;
  productTelemetry?: ProductTelemetryCapture;
  threadRecord: RoutineThreadRecord;
  dayPost: RoutineReadBack;
  resolveAccess(): Promise<RoutineRuntimeAccess>;
}

/** Execute or reattach one durable routine attempt from app-owned checkpoints. */
export async function executeRoutineOccurrence(
  input: {
    env: PlatformEnv;
    store: RoutineStore;
    occurrenceId: string;
    attempt: number;
  },
  dependencies: RoutineExecutionDependencies = {},
): Promise<RoutineExecutionOutcome> {
  const now = dependencies.now ?? Date.now;
  const current = await input.store.getRun(input.occurrenceId);
  if (!current || !['admitting', 'running'].includes(current.status)) return 'superseded';
  const routine = await input.store.getRoutineOrTrigger(current.routineId);
  if (!routine || routine.deletedAt !== null || routine.version < current.routineVersion) {
    await failUnsettledRun(
      input.store,
      current.id,
      'result_invalid',
      'The saved routine revision is unavailable.',
      now(),
    );
    return 'completed';
  }
  const admission = (await input.store.listAdmissions(current.id))
    .find((candidate) => candidate.attempt === input.attempt);
  if (!admission) return 'superseded';
  // An event trigger's run is narrowed by its source, so no other source may
  // start one. Nobody's task failed, so it counts against nothing.
  if ((routine.triggerKind === 'event') !== (current.triggerSource === 'event')) {
    if (current.status === 'running') {
      await abortRefusedAttempt(current, admission, dependencies.handle);
      await settleRefusedWithoutPreparation({ env: input.env, run: current, admission, attempt: input.attempt }, dependencies);
    }
    await skipRun(input.store, current.id, now(), SOURCE_MISMATCH_SKIP);
    return 'completed';
  }
  // A dispatched run has them in its envelope.
  const events = current.triggerSource === 'event' && !current.flueAgentEnvelope
    ? await input.store.occurrenceEvents(current.id) : [];
  if (current.triggerSource === 'event' && !current.flueAgentEnvelope && !events.length) {
    await skipRun(input.store, current.id, now(), EVENT_GONE_SKIP);
    return 'completed';
  }
  // A suspended or ended installation starts nothing and is delivered
  // nothing: the occurrence is skipped, with no notice, no pause and no
  // failure counted, and never replayed on resume. One never prepared is
  // skipped here. One already prepared has its dispatched attempt stopped
  // first, then goes on below only to settle what preparing it opened (its
  // Work and usage).
  const refused = await installationRefusesWork(input.env);
  if (refused && current.status === 'admitting') {
    await skipRun(input.store, current.id, now(), REFUSED_SKIP);
    return 'completed';
  }
  if (refused) await abortRefusedAttempt(current, admission, dependencies.handle);

  // One heartbeat reads a dispatched run at a time; a reattached one claims
  // its lease before preparing anything, a dispatching one once it is running.
  // Recovery loads on first use: the lease, delivery recovery and notices (recovery.ts).
  const recovery = await import('./recovery.ts');
  const observation = new recovery.RoutineObservation(input.store, current.id, now, dependencies.observerId);
  if (current.status === 'running' && !current.flueAgentSettlement && !refused) {
    const claim = await observation.claim();
    if (claim !== 'claimed') return claim === 'held' ? 'resumable' : 'superseded';
  }
  try {
    return await executeObservedOccurrence(input, dependencies, {
      current, routine, admission, refused, observation, now, recovery, events,
    });
  } finally {
    await observation.release();
  }
}

async function executeObservedOccurrence(
  input: { env: PlatformEnv; store: RoutineStore; occurrenceId: string; attempt: number },
  dependencies: RoutineExecutionDependencies,
  context: {
    current: RoutineRun;
    routine: RoutineDefinition;
    admission: RoutineAdmissionAttempt;
    refused: boolean;
    observation: RoutineObservation;
    now: () => number;
    recovery: typeof import('./recovery.ts');
    events: readonly RoutineEventContent[];
  },
): Promise<RoutineExecutionOutcome> {
  const { current, routine, admission, refused, observation, now, recovery, events } = context;
  let prepared: PreparedExecution;
  let access: RoutineRuntimeAccess | undefined;
  const resolveAccess = dependencies.resolveAccess ?? resolveRoutineRuntimeAccess;
  try {
    const settingsStore = dependencies.settingsStore ?? getSettingsStore(input.env);
    await (dependencies.loadCatalog ?? loadModelCatalog)(settingsStore, input.env).catch(() => undefined);
    access = await resolveAccess(current, routine, input.env);
    prepared = await prepareExecution(
      { ...input, run: current, routine, admission, access, settingsStore, events },
      dependencies,
    );
  } catch (error) {
    if (error instanceof RoutineSupersededError) return 'superseded';
    if (refused) {
      await settleRefusedWithoutPreparation(
        { env: input.env, run: current, admission, attempt: input.attempt },
        dependencies,
      );
      await skipRun(input.store, current.id, now(), REFUSED_SKIP);
      return 'completed';
    }
    // The deployment keyring not loading is transient: the occurrence waits
    // for a later heartbeat, and nothing is failed, paused or posted for it.
    if (isCredentialKeyringUnavailable(error)) return 'resumable';
    // Slack or a store that did not answer proves nothing about access: the
    // occurrence waits for a later heartbeat while it can still deliver.
    const unverified = recovery.isTransientVerification(error);
    if (unverified && now() < recovery.deliveryRecoveryDeadlineAt(current)) {
      await recovery.recordRecovery(input.store, current, 'access', recovery.transientReason(error), 'deferred', now());
      return 'resumable';
    }
    const diagnostic = runFailure(error, 'prepare');
    const failure = runtimeFailure(unverified ? recovery.accessUnverifiedFailure() : error, false);
    // Its Agent's app is away from the DM it posts in: this occurrence is skipped and the schedule stays on.
    const agentAppAway = error instanceof RoutineAgentAppUnavailableError && current.status === 'admitting';
    // A skip would use up a one-time schedule: it waits for the app until its deadline.
    if (agentAppAway && current.triggerSource === 'once' && routine.triggerKind === 'once' && now() < current.deadlineAt) {
      return 'resumable';
    }
    if (!agentAppAway) await pauseForAuthorityFailure(routine, failure.failureClass, input.env, input.store);
    const creditedBack = await creditBackFailedRun(
      hostedRun(input.env, admission.flueAgentReceipt?.submissionId),
      creditBackReason(failure.failureClass, { funding: planFunding(undefined) }),
    );
    let terminalFailure = false;
    if (
      failure.failureClass === 'assignment_missing' &&
      current.status === 'admitting' &&
      routine.destination.kind === 'channel'
    ) {
      await skipRun(input.store, current.id, now(), {
        failureClass: 'assignment_missing',
        publicError: failure.publicError,
        skipReason: 'unresolved_assignment',
      }, diagnostic);
    } else if (agentAppAway) {
      await skipRun(input.store, current.id, now(), { ...failure, skipReason: 'agent_app_unavailable' }, diagnostic);
    } else {
      await failUnsettledRun(
        input.store,
        current.id,
        failure.failureClass,
        failure.publicError,
        now(),
        diagnostic,
      );
      terminalFailure = true;
    }
    if (terminalFailure) {
      await recovery.deliverPrepareFailureNotice({
        env: input.env, store: input.store, run: current, routine,
        resolveAccess: (terminal) => resolveAccess(terminal, routine, input.env, { notice: true }),
        threadRecord: dependencies.threadRecord ?? getConfigStore(input.env),
        publicError: failure.publicError, creditedBack, now,
      });
    }
    if (terminalFailure) {
      await recovery.reportOperatorIncident(input.store, current.id,
        current.flueAgentSettlement?.outcome === 'completed' ? 'authorization'
          : current.status === 'running' ? 'execution' : 'admission',
        now());
    }
    return 'completed';
  }
  if (prepared.run.flueAgentSettlement) {
    try {
      await recordUsage(prepared, prepared.run.flueAgentSettlement, prepared.receipt?.submissionId);
      if (refused) return await skipWithoutResult(prepared, REFUSED_SKIP, now());
      return await finalizeSettlement(prepared, prepared.run.flueAgentSettlement, now(), prepared.receipt?.submissionId);
    } finally {
      await prepared.usageRecorder?.repairAfterTerminal();
      prepared.persistence.emit(prepared.run, prepared.receipt?.submissionId);
    }
  }
  if (!observation.claimed && !refused) {
    const claim = await observation.claim();
    if (claim !== 'claimed') return claim === 'held' ? 'resumable' : 'superseded';
  }

  // The agent module carries the whole turn runtime (Flue, provider SDKs,
  // the sandbox shell). Loading it here, when a routine actually runs, keeps
  // it out of the Worker's startup graph for every Admin and Slack request.
  const { ChickpeaRoutineExecution } = await import('../agents/routine-execution.ts');
  const { RoutineSideEffectTracker } = await import('./side-effects.ts');
  const handle = dependencies.handle ?? init(ChickpeaRoutineExecution, {
    id: prepared.envelope.instanceId,
    ...(prepared.receipt?.uid ? { uid: prepared.receipt.uid } : {}),
  });
  let receipt = prepared.receipt;
  const { runtimePlan } = executionInitialData(prepared.envelope);
  let tracker: RoutineSideEffectTracker | undefined = receipt
    ? new RoutineSideEffectTracker(receipt.submissionId, runtimePlan)
    : undefined;
  const sideEffects = () => recovery.summarizeSideEffects(tracker, prepared);
  let modelSettled = false;
  // Why the attempt ended without a result to post: refused, or an outage.
  let withoutResult: SkipReason | undefined;
  let failureCause: RoutineFailureClass | undefined;
  let diagnostic: RunFailure | undefined;
  const steps = new Set<string>();
  let settledUsage: RoutineAgentUsageV1 | null = null;
  let settlement: RoutineAgentSettlementV1;
  let review: RunReviewSession | undefined;
  // Only model execution and result validation belong to this catch. Once a
  // settlement is saved, delivery cannot rewrite it as a different execution.
  try {
    // Its dispatched attempt was stopped above; the refusal settles like one met mid-run.
    if (refused) throw new InstallationNotAdmittedError();
    if (!receipt) {
      if (now() >= prepared.run.deadlineAt) {
        throw new RoutineRuntimeError(
          'deadline_exceeded',
          'The routine occurrence exceeded its execution deadline.',
        );
      }
      if (runtimePlan.runtimeModelRoute?.source === 'native_engine') {
        await (await import('./engine-dispatch.ts')).requireRoutineEngine(input.env, prepared.envelope.instanceId);
      }
      let admitted: DispatchReceipt;
      try {
        const { message, initialData, idempotencyKey } = prepared.envelope;
        // Model access reads the stored envelope. A different creation plan
        // cannot make a released Agent understand it. Let the next heartbeat retry.
        admitted = await handle.dispatch({ message, initialData, idempotencyKey });
      } catch (error) {
        if (now() < prepared.run.deadlineAt) {
          emitDispatchDeferred(prepared.run, error);
          return 'resumable';
        }
        throw error;
      }
      const checkpoint = boundedReceipt(admitted);
      const recorded = await input.store.recordAgentReceipt({
        occurrenceId: prepared.run.id,
        attempt: input.attempt,
        receipt: checkpoint,
        at: now(),
      });
      receipt = recorded.flueAgentReceipt ?? checkpoint;
      tracker = new RoutineSideEffectTracker(receipt.submissionId, runtimePlan);
    }
    await prepared.workLifecycle?.markInvoked();

    // An event is an outside sender's text, which no one here agreed to share.
    review = prepared.run.triggerSource === 'event' ? undefined : await startRunReview(input.env, {
      surface: 'routine',
      // Fails closed: a Channel routine is copied only once Slack said its Channel is unshared.
      sharedChannel: prepared.routine.destination.kind !== 'direct_thread' && prepared.access.channelShared !== false,
      grantsWebsiteLogins: runGrantsWebsiteLogins(runtimePlan, prepared.access.config.agent.websiteLogins),
      ...(runtimePlan.websiteLogins ? { planWebsiteLogins: runtimePlan.websiteLogins } : {}),
      settings: () => prepared.settings,
    });
    const remainingMs = prepared.run.deadlineAt - now();
    if (remainingMs <= 0) {
      await handle.abort();
      throw new RoutineRuntimeError(
        'deadline_exceeded',
        'The routine occurrence exceeded its execution deadline.',
      );
    }
    const { submissionId } = receipt;
    const observer = tracker!;
    let reply: AgentReply;
    observation.renewWhile();
    try {
      reply = await handle.read(receipt as DispatchReceipt, {
        signal: AbortSignal.timeout(remainingMs),
        onEvent: (event) => {
          observer.observe(event);
          try {
            if (event.type === 'message-started' && event.submissionId === submissionId) {
              steps.add(event.turnId ?? event.messageId);
            }
          } catch { /* Counting steps cannot interrupt a read. */ }
          review?.ingest(event, submissionId);
        },
      });
    } catch (error) {
      if (isLocalReadInterruption(error) && now() < prepared.run.deadlineAt) return 'resumable';
      if (isLocalReadInterruption(error)) {
        await handle.abort().catch(() => undefined);
        throw new RoutineRuntimeError(
          'deadline_exceeded',
          'The routine occurrence exceeded its execution deadline.',
        );
      }
      throw error;
    } finally {
      observation.stopRenewing();
    }

    settledUsage = routineUsageFromAgentReply(reply, prepared.access.config.model);
    await prepared.workLifecycle?.settleExecution({
      outcome: 'succeeded',
      rawStatus: 'flue_succeeded',
      flueSubmissionRef: opaqueId('fluesubmission', reply.submissionId),
    });
    modelSettled = true;
    await prepared.prompt?.confirmMemory();
    const result = await routineResult(reply, prepared.run, prepared.routine);
    if (prepared.sandboxUnavailableFallback) {
      result.message = result.message
        ? `${SANDBOX_UNAVAILABLE_FALLBACK_NOTICE}\n\n${result.message}`
        : SANDBOX_UNAVAILABLE_FALLBACK_NOTICE;
    }
    settlement = {
      schemaVersion: 1,
      outcome: 'completed',
      settledAt: now(),
      result: { ...result, toolCallCount: observer.toolCallCount, usage: settledUsage },
      sideEffects: await sideEffects(),
    };
  } catch (error) {
    diagnostic = runFailure(error, modelSettled ? 'result' : receipt ? 'model' : 'dispatch', runtimePlan.runtimeModelRoute?.source);
    diagnostic.modelSteps = steps.size;
    const toolCallCount = tracker?.toolCallCount ?? 0;
    const effects = await sideEffects();
    // Recover any last spend unless admission or the engine confirmed no request was made.
    const refusal = runtimePlan.runtimeModelRoute?.source === 'native_engine' && receipt !== null &&
      !isCreditsExhausted(error) && !dailyLimitOf(error) ?
      await (await import('./engine-report.ts')).occurrenceRefusal(input.env, {
        occurrenceId: prepared.run.id, attemptId: prepared.envelope.attemptId, submissionId: receipt.submissionId,
      }) : undefined;
    if (refusal) diagnostic.engineRefusal = refusal;
    const provider = runtimePlan.installation && runtimePlan.runtimeModelRoute?.source === 'native_engine'
      ? runtimePlan.runtimeModelRoute.engine === 'codex' ? 'ChatGPT' : 'Claude' : undefined;
    if (runtimePlan.runtimeModelRoute?.source === 'native_engine' && error instanceof AgentRunError &&
        (error.cause as { type?: unknown } | undefined)?.type === 'routine_engine_close') {
      error = new RoutineRuntimeError('internal_error', 'The routine could not complete safely.');
    }
    failureCause = runtimeFailure(error, false, refusal, provider).failureClass;
    // A model request the installation's admission refused, or the deployment
    // keyring not loading, ended the attempt: not the routine's failure.
    withoutResult = isInstallationRefusal(error) ? REFUSED_SKIP
      : isCredentialKeyringUnavailable(error) ? KEYRING_UNAVAILABLE_SKIP
      : undefined;
    // Only a write that may or may not have happened makes the outcome unknown.
    const failure = withoutResult ?? runtimeFailure(error, effects.uncertainWrites > 0, refusal, provider, diagnostic.cause);
    settlement = {
      schemaVersion: 1,
      outcome: error instanceof AgentRunError && error.outcome === 'aborted' ? 'aborted' : 'failed',
      settledAt: now(),
      failureClass: failure.failureClass,
      publicError: failure.publicError,
      toolCallCount,
      usage: settledUsage,
      sideEffects: effects,
    };
    if (!modelSettled) {
      await prepared.workLifecycle?.settleExecution({
        ...(withoutResult === REFUSED_SKIP
          ? refusedExecutionSettlement(receipt !== null)
          : effects.uncertainWrites > 0
            ? { outcome: 'ambiguous' as const, rawStatus: 'flue_ambiguous' }
            : { outcome: 'failed' as const, rawStatus: 'flue_failed' }),
        safeFailureCode: routineLifecycleFailureCode(failure.failureClass),
        ...(receipt ? { flueSubmissionRef: opaqueId('fluesubmission', receipt.submissionId) } : {}),
      });
    }
  }
  try {
    // The settlement is saved before anything is recorded or posted from it.
    // Observers that overlap read the same reply: the first saved settlement
    // stands, and an observer that lost the race continues with it.
    try {
      prepared.run = await input.store.recordAgentSettlement({
        occurrenceId: prepared.run.id,
        settlement,
      });
    } catch (error) {
      // A run that ended under its observer (an installation refusal) refuses the settlement, but its model use was spent.
      await recordUsage(prepared, settlement, receipt?.submissionId, tracker?.steps());
      throw error;
    }
    const saved = prepared.run.flueAgentSettlement ?? settlement;
    const own = JSON.stringify(saved) === JSON.stringify(settlement);
    // The row is written after the tracker summarized, with the terminal; a settlement another observer saved keeps its own.
    await recordUsage(prepared, saved, receipt?.submissionId, own ? tracker?.steps() : undefined);
    // Refused while the attempt ran: the settlement is kept, the occurrence
    // is skipped, and nothing is posted or counted against the routine.
    if (!own) withoutResult = undefined;
    withoutResult ??= await installationRefusesWork(input.env) ? REFUSED_SKIP : undefined;
    if (withoutResult) return await skipWithoutResult(prepared, withoutResult, now(), own ? diagnostic : undefined);
    const finalized = await finalizeSettlement(prepared, saved, now(), receipt?.submissionId,
      own ? failureCause : undefined, own ? diagnostic : undefined);
    // Last, after the result and any notice reached Slack.
    if (finalized === 'completed') await review?.finish(routineRunReviewEnding(prepared, saved));
    return finalized;
  } finally {
    await prepared.usageRecorder?.repairAfterTerminal();
    prepared.persistence.emit(prepared.run, receipt?.submissionId);
  }
}

async function prepareExecution(
  input: {
    env: PlatformEnv;
    store: RoutineStore;
    run: RoutineRun;
    routine: RoutineDefinition;
    admission: RoutineAdmissionAttempt;
    attempt: number;
    access: RoutineRuntimeAccess;
    settingsStore: SettingsStore;
    events: readonly RoutineEventContent[];
  },
  dependencies: RoutineExecutionDependencies,
): Promise<PreparedExecution> {
  const now = dependencies.now ?? Date.now;
  // Checked only once live access resolves, so an occurrence that expired
  // before it began still reaches its destination with the failure notice.
  // A dispatched one goes on: it stops its agent and settles what it did.
  if (input.run.deadlineAt <= now() && !input.run.flueAgentSettlement && !input.run.flueAgentEnvelope) {
    throw new RoutineRuntimeError(
      'deadline_exceeded',
      'The routine occurrence expired before execution began.',
    );
  }
  const access = input.access;
  const settingsStore = input.settingsStore;
  if (input.run.flueAgentEnvelope) {
    (await import('./reattachment.ts')).assertRoutineReattachmentAttribution(input.run, input.run.flueAgentEnvelope, access);
    if (access.actorMembershipId) await recordAttemptSpeaker(settingsStore, input.run, input.run.flueAgentEnvelope, access);
  }
  const usageStore = dependencies.usageStore ?? getUsageStore(input.env);
  const resolveModel = dependencies.resolveModel ?? resolveRuntimeModel;
  const frozenInitialData = input.run.flueAgentEnvelope
    ? executionInitialData(input.run.flueAgentEnvelope)
    : undefined;
  if (!input.run.flueAgentSettlement && (input.run.providerAuthRoute === 'openai_subscription' ||
      frozenInitialData && retiredPlan(frozenInitialData.runtimePlan))) {
    throw new RoutineRuntimeError('credential_unavailable', 'The model provider needs setup before this routine can run.');
  }
  const native = access.engine?.resolvedModel;
  // The connection changed from a subscription to a key after this run was admitted.
  if (!frozenInitialData && input.admission.engine && !native) throw providerSetupRequired(access.config.model.split('/')[0]!, true);
  const runtimeModel = frozenInitialData
    ? {
        model: frozenInitialData.runtimePlan.runtimeModel ?? frozenInitialData.runtimePlan.model,
        ...(input.run.providerAuthRoute
          ? { providerAuthRoute: input.run.providerAuthRoute }
          : {}),
      }
    : native ? { model: native.runtimeModel } : await resolveModel(access.config.agentId, access.config.model, {
        settings: settingsStore,
        env: input.env,
      });
  const runtimeModelRoute = frozenInitialData
    ? frozenInitialData.runtimePlan.runtimeModelRoute
    : native?.runtimeModelRoute ?? freezeRuntimeModelRoute(access.config.model, runtimeModel.providerAuthRoute, input.env);
  const engine = runtimeModelRoute?.source === 'native_engine' ? runtimeModelRoute.engine : undefined;
  if (input.admission.engine && !engine) throw new Error('Expected an engine dispatch.');
  const modelCredential = engine ? null : access.config.modelCredential ?? await (
    dependencies.resolveCredential ?? resolveModelCredentialAttribution
  )(
    access.config.model,
    input.env,
    settingsStore,
    usageStore,
    { modelRoute: access.config.modelRoute },
  ).catch(() => null);
  const dayPost = await (await import('./day-post.ts')).prepareRoutineDayPost({
    ...input,
    ...(input.run.flueAgentEnvelope ? { dispatchedPrompt: executionPrompt(input.run.flueAgentEnvelope) } : {}),
    now,
  });
  // Only the attempt that dispatches builds the prompt. A reattached run keeps
  // its frozen envelope: it reads no Slack history and builds nothing, so a
  // channel edit, a new message or a spent read budget cannot change it.
  const prompt = input.run.flueAgentEnvelope ? undefined : await (dependencies.preparePrompt ?? prepareRoutinePrompt)(
    input.run,
    input.routine,
    access,
    input.env,
    access.client,
    undefined,
    dayPost,
    input.events,
  );
  // Quarantined memory could never deliver.
  if (prompt?.quarantined) {
    throw new RoutineRuntimeError('access_denied', 'Channel access changed while the routine was running.');
  }
  const attemptId = input.admission.attemptId;
  if (!attemptId) throw new Error('Routine attempt identity is unavailable.');
  const startedAt = input.run.startedAt ?? now();
  let envelope = input.run.flueAgentEnvelope;
  let sandboxUnavailableFallback = false;
  if (!envelope) {
    const resolvedParts = await resolveAgentRunPlan({
      assignment: routineAssignment(input.routine, access, modelCredential),
      model: access.config.model,
      workspaceId: input.routine.workspaceId,
      connections: { admitted: access.effectiveConnections ?? [] },
      resolvedModel: { runtimeModel: runtimeModel.model, ...(runtimeModelRoute ? { runtimeModelRoute } : {}) },
      env: input.env,
      settings: settingsStore,
      // Same store authority as a Slack turn: a routine's Agent keeps whatever
      // image role its workspace or per-Agent override resolves to.
      roles: dependencies.modelRoleReader ?? getConfigStore(input.env),
      resolveModel,
      decideCodingWorkspace: dependencies.codingWorkspaceConfigured
        ? async () => {
            const configured = await dependencies.codingWorkspaceConfigured!(access.config, input.env);
            const installed = (dependencies.sandboxInstalled ?? sandboxBindingInstalled)(input.env);
            return {
              capability: configured && installed ? 'available' as const : 'unavailable' as const,
              unavailableFallback: configured && !installed,
            };
          }
        : () => (dependencies.resolveWorkspaceDecision ?? resolveCodingWorkspaceDecision)(
            access.config,
            input.env,
            settingsStore,
          ),
    });
    const parts = input.run.triggerSource === 'event' ? eventRunParts(resolvedParts) : resolvedParts;
    const installation = installationOwnershipOf(input.env);
    envelope = createEnvelope({
      ...(installation ? { installation } : {}),
      routine: input.routine,
      run: input.run,
      access,
      prompt: prompt!,
      attemptId,
      parts,
      events: input.events.length,
      ...(access.actorMembershipId
        ? { principal: await (await import('./principal-attributes.ts'))
            .routinePrincipalAttributes(input.store, input.run, input.routine, access, prompt!, startedAt) }
        : {}),
    });
    sandboxUnavailableFallback = parts.sandboxUnavailableFallback;
  }
  // Validate the admitted envelope before starting. The workspace tools open
  // the coding workspace themselves, and the Agent releases it when its run
  // settles, so this relay prepares and releases nothing.
  executionInitialData(envelope);
  const dispatch = {
    occurrenceId: input.run.id,
    attempt: input.attempt,
    startedAt,
    envelope,
    resolvedAccessHash: access.accessHash,
    resolvedAgentId: access.config.agentId,
    resolvedAuthorityReceiptId: access.authorityReceiptId ?? 'legacy_authority',
    resolvedRunsAsMembershipId: access.actorMembershipId ?? 'legacy_membership',
    model: access.config.model,
    ...(runtimeModel.providerAuthRoute ? { providerAuthRoute: runtimeModel.providerAuthRoute } : {}),
    traceId: input.run.id,
  };
  const started = engine && !frozenInitialData
    ? await (await import('./engine-dispatch.ts')).prepareEngineDispatch(input.env, dispatch)
    : await input.store.prepareAgentDispatch(dispatch);
  if (started === 'superseded') throw new RoutineSupersededError();
  const run = await input.store.getRun(input.run.id);
  if (!run) throw new Error('Routine occurrence was not readable after admission.');

  const usageEnabled = dependencies.usageRecordingEnabled ?? usageRuntimeRecordingEnabled(input.env);
  const persistence = new RoutinePersistenceTracker({
    usageEnabled,
    workExpected: Boolean(run.canonicalRunId),
    sink: dependencies.persistenceTelemetrySink ?? console,
  });
  const usageRecorder = usageEnabled
    ? new RoutineUsageRecorder({
        operationId: run.id,
        executionId: `exec:${run.id}:${attemptId}`,
        ...(run.canonicalRunId ? { runId: run.canonicalRunId as RunId } : {}),
        startedAt: run.startedAt ?? run.queuedAt,
        workspaceId: input.routine.workspaceId,
        channelId: input.routine.channelId,
        ...(input.routine.destination.kind === 'direct_thread'
          ? { channelLabel: null, conversationKind: 'direct_message' as const }
          : {}),
        agentId: access.config.agentId,
        agentLabel: access.config.agent.name,
        routineId: input.routine.id,
        routineLabel: input.routine.name,
        ...(engine ? { engine } : {}),
        requestedModel: engine && frozenInitialData ? frozenInitialData.runtimePlan.model : access.config.model,
        requesterMembershipId: engine ? run.resolvedRunsAsMembershipId : access.actorMembershipId ?? null,
        executionPrincipalId: access.config.agentId,
        modelAttribution: access.config.modelAttribution,
        credentialRefId: modelCredential?.credentialRefId ?? null,
        credentialVersion: modelCredential?.version ?? null,
        store: usageStore,
        platformEnv: input.env,
        persistenceMode: 'durable',
        ...(run.flueAgentSettlement
          ? { replaySettlementAt: run.flueAgentSettlement.settledAt }
          : {}),
        deadlineAt: run.deadlineAt,
        now,
        onPersistence: (event) => persistence.recordUsage(event),
      })
    : undefined;
  await usageRecorder?.admit();

  const workLifecycle = await createRoutineShadowLifecycle({
    run,
    access,
    envelope,
    providerAuthRoute: runtimeModel.providerAuthRoute,
    modelCredential: modelCredential ?? undefined,
    workStore: dependencies.workStore ?? getWorkStore(input.env),
    env: input.env,
    attemptNumber: input.attempt,
    now,
    onGap: () => persistence.recordWorkGap(),
  });
  if (workLifecycle) {
    persistence.linkWork();
    usageRecorder?.linkRunExecution(workLifecycle.executionId);
  }
  return {
    store: input.store,
    run,
    routine: input.routine,
    access,
    prompt,
    turn: prompt?.turn ?? routineTurn(run, input.routine, access),
    settings: settingsStore,
    clock: now,
    ...(dependencies.sleep ? { sleep: dependencies.sleep } : {}),
    prepareMemoryLease: (current) => (dependencies.prepareMemoryLease ?? prepareRoutineMemoryLease)(
      run, input.routine, current, input.env,
    ),
    envelope,
    env: input.env,
    receipt: input.admission.flueAgentReceipt ?? null,
    ...(usageRecorder ? { usageRecorder } : {}),
    ...(workLifecycle ? { workLifecycle } : {}),
    persistence,
    sandboxUnavailableFallback,
    ...(dependencies.productTelemetry ? { productTelemetry: dependencies.productTelemetry } : {}),
    threadRecord: dependencies.threadRecord ?? getConfigStore(input.env),
    dayPost,
    resolveAccess: () => (dependencies.resolveAccess ?? resolveRoutineRuntimeAccess)(run, input.routine, input.env),
  };
}

/** The routine's Agent as assigned to its destination, with this attempt's model credential. */
function routineAssignment(
  routine: RoutineDefinition,
  access: RoutineRuntimeAccess,
  modelCredential: EffectiveSlackConfig['modelCredential'] | null,
): ResolvedAssignment {
  return {
    workspaceId: routine.workspaceId,
    channelId: routine.channelId,
    agentId: access.config.agentId,
    agent: access.config.agent,
    model: access.config.model,
    ...(access.config.effort ? { effort: access.config.effort } : {}),
    modelAttribution: access.config.modelAttribution,
    ...(access.config.modelRoute ? { modelRoute: access.config.modelRoute } : {}),
    ...(access.config.ownerIncarnation ? { ownerIncarnation: access.config.ownerIncarnation } : {}),
    ...(modelCredential ? { modelCredential } : {}),
  };
}

/**
 * A Channel's access does not fence which bot speaks, so a later attempt may
 * speak as another bot than its envelope names. Its Slack tools take the bot
 * this attempt's access chose, as its post does: the Agent reads it under the
 * run key (runSpeaker).
 */
async function recordAttemptSpeaker(
  settings: SettingsStore,
  run: RoutineRun,
  envelope: RoutineAgentDispatchEnvelope,
  access: RoutineRuntimeAccess,
): Promise<void> {
  if (envelope.schemaVersion !== 2) return;
  const key = routineSpeakerSettingKey(routineOccurrenceRunKey(run.id));
  const enveloped = envelope.message.attributes.speakerBotUserId;
  const current = serializeRoutineSpeaker(access.speaker);
  const effective = await settings.getSetting(key) ??
    serializeRoutineSpeaker(enveloped ? { kind: 'own_bot', botUserId: enveloped } : undefined);
  if (effective !== current) await settings.setSetting(key, current);
}

function createEnvelope(input: {
  installation?: InstallationOwnership;
  routine: RoutineDefinition;
  run: RoutineRun;
  access: RoutineRuntimeAccess;
  prompt: PreparedRoutinePrompt;
  attemptId: string;
  parts: AgentRunPlanParts;
  events: number;
  principal?: RoutinePrincipalAttributes;
}): RoutineAgentDispatchEnvelopeV2 {
  const runtimePlan = compileAgentRunPlan(input.parts, {
    ...(input.installation ? { installation: input.installation } : {}),
    turn: input.prompt.turn,
    instructions: routinePlanInstructions(input.routine, input.run, input.access),
    memoryEpoch: input.prompt.memoryEpoch,
    // Artifacts follow the saved destination only. The prompt turn's
    // thread is the synthetic due-time stamp when no thread was saved.
    artifactThreadTs: input.routine.destination.threadTs ?? null,
  });
  const initialData: RoutineExecutionInitialData = {
    runtimePlan,
    requestedModel: input.access.config.model,
    ...(input.run.triggerSource === 'event' ? { events: input.events } : {}),
    connectorUsageCorrelation: {
      operationId: input.run.id,
      ...(input.run.canonicalRunId ? { runId: input.run.canonicalRunId } : {}),
    },
  };
  return {
    schemaVersion: 2,
    attemptId: input.attemptId,
    instanceId: input.installation
      ? scopedObjectName(input.installation, opaqueId('routineagent', input.attemptId))
      : opaqueId('routineagent', input.attemptId),
    idempotencyKey: input.attemptId,
    message: {
      kind: 'signal',
      type: ROUTINE_SCHEDULE_SIGNAL_TYPE,
      body: input.prompt.prompt,
      attributes: {
        routineId: input.routine.id,
        occurrenceId: input.run.id,
        workspaceId: input.routine.workspaceId,
        conversationId: input.routine.channelId,
        destinationKind: input.routine.destination.kind,
        ownerAgentId: input.access.config.agentId,
        ownerMembershipId: input.access.actorMembershipId ?? 'legacy_membership',
        threadTs: input.routine.destination.threadTs ?? '',
        triggerSource: input.run.triggerSource,
        scheduledFor: String(input.run.scheduledFor),
        // Mirrors the actor the prompt stamped into its envelope so admission
        // can cross-check identity, not only the due time.
        actorSlackUserId: input.access.actorSlackUserId ?? input.routine.creatorUserId,
        ...input.principal,
      },
    },
    initialData,
  };
}

function executionInitialData(envelope: RoutineAgentDispatchEnvelope): RoutineExecutionInitialData {
  return parseRoutineExecutionInitialData(envelope.initialData);
}

function executionPrompt(envelope: RoutineAgentDispatchEnvelope): string {
  return envelope.schemaVersion === 1 ? envelope.message : envelope.message.body;
}

async function createRoutineShadowLifecycle(
  input: {
    run: RoutineRun;
    access: RoutineRuntimeAccess;
    envelope: RoutineAgentDispatchEnvelope;
    providerAuthRoute: ProviderAuthRoute | undefined;
    modelCredential:
      | NonNullable<Awaited<ReturnType<typeof resolveModelCredentialAttribution>>>
      | undefined;
    workStore: WorkStore;
    env: PlatformEnv | undefined;
    attemptNumber?: number;
    now?: () => number;
    onGap?: () => void;
  },
): Promise<ShadowWorkLifecycle | undefined> {
  const {
    run,
    access,
    envelope,
    providerAuthRoute,
    modelCredential,
    workStore,
    env,
    attemptNumber = 1,
    now = Date.now,
    onGap,
  } = input;
  if (!run.canonicalRunId) return undefined;
  try {
    const lifecycle = await beforeOccurrenceDeadline(
      () => createWorkExecutionLifecycle(workStore, {
        runId: run.canonicalRunId!,
        attemptNumber,
        executorKind: 'agent',
        agentName: access.config.agentId,
        canonicalModel: access.config.model,
        flueInstanceRef: opaqueId('flueinstance', envelope.instanceId),
        routeEvidence: safeRuntimeModelRouteEvidence(
          access.config.model,
          providerAuthRoute,
          modelCredential,
          env,
        ),
      }, {
        mode: 'observe',
        persistenceMode: 'durable',
        deadlineAt: run.deadlineAt,
        now,
        ...(onGap ? { onGap } : {}),
      }),
      run.deadlineAt,
      now,
    );
    if (!lifecycle) {
      onGap?.();
      return undefined;
    }
    const ledgerInput = run.triggerSource === 'event' ? EVENT_RUN_LEDGER_INPUT : executionPrompt(envelope);
    return await lifecycle.prepareExecution(ledgerInput) ? lifecycle : undefined;
  } catch {
    onGap?.();
    return undefined;
  }
}

async function beforeOccurrenceDeadline<T>(
  work: () => Promise<T>,
  deadlineAt: number,
  now: () => number,
): Promise<T | undefined> {
  const remainingMs = deadlineAt - now();
  if (remainingMs <= 0) return undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      work().then((value) => ({ kind: 'value' as const, value })),
      new Promise<{ kind: 'expired' }>((resolve) => {
        timer = setTimeout(() => resolve({ kind: 'expired' }), remainingMs);
      }),
    ]);
    return result.kind === 'value' ? result.value : undefined;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function finalizeSettlement(
  prepared: PreparedExecution,
  settlement: RoutineAgentSettlementV1,
  at: number,
  submissionId: string | undefined,
  cause?: RoutineFailureClass,
  diagnostic?: RunFailure,
): Promise<RoutineExecutionOutcome> {
  const recovery = await import('./recovery.ts');
  if (settlement.outcome === 'completed') {
    prepared.run = await prepared.store.getRun(prepared.run.id) ?? prepared.run;
    let failure: RoutineRuntimeError | undefined;
    let failedStage: IncidentStage = 'delivery';
    let checkedAccess: RoutineRuntimeAccess | undefined;
    // Today's post already says this: nothing is posted, as for post_on_change.
    let unchanged = false;
    let recovered = false;
    if (settlement.result.status === 'succeeded') {
      const delivery = await recovery.deliverSavedResult(prepared, settlement, submissionId);
      if (delivery.kind === 'resumable') return 'resumable';
      unchanged = delivery.kind === 'unchanged';
      recovered = delivery.recovered;
      if (delivery.kind === 'failed') {
        failure = delivery.failure;
        failedStage = delivery.stage;
        checkedAccess = delivery.access;
      }
    }
    if (unchanged || settlement.result.status !== 'succeeded') {
      await prepared.workLifecycle?.settleWithoutDelivery({ terminalDisposition: 'no_op' });
    }
    if (failure) {
      await creditBackFailedRun(
        hostedRun(prepared.env, submissionId),
        creditBackReason(failure.failureClass, {
          funding: planFunding(executionInitialData(prepared.envelope).runtimePlan),
          toolCallCount: settlement.result.toolCallCount,
        }),
      );
      if (failedStage === 'authorization') {
        await pauseForAuthorityFailure(prepared.routine, failure.failureClass, prepared.env, prepared.store);
      }
    }
    const usage = settlement.result.usage;
    const status = failure ? 'failed' : unchanged ? 'no_op' : settlement.result.status;
    prepared.run = await prepared.store.transitionRun({
      occurrenceId: prepared.run.id,
      from: ['running'],
      to: status,
      at,
      ...(failure ? {
        failureClass: failure.failureClass, publicError: failure.publicError,
        diagnostic: runFailure(failure, failedStage === 'authorization' ? 'authorization' : 'delivery'),
      } : {}),
      model: routineModelLabel(usage.returnedModel, usage.requestedModel),
      ...(usage.inputTokens === null ? {} : { inputTokens: usage.inputTokens }),
      ...(usage.outputTokens === null ? {} : { outputTokens: usage.outputTokens }),
      ...(usage.cacheReadTokens === null ? {} : { cacheReadTokens: usage.cacheReadTokens }),
      ...(usage.cacheWriteTokens === null ? {} : { cacheWriteTokens: usage.cacheWriteTokens }),
      ...(prepared.usageRecorder ? {
        usageLedgerOperationId: prepared.run.id, usageProvenance: 'usage_ledger' as const,
      } : {}),
      usageCompleteness: usage.completeness,
      toolCallCount: settlement.result.toolCallCount,
      changeKeyHash: settlement.result.changeKeyHash,
      suppressedAsNoOp: unchanged || settlement.result.suppressedAsNoOp,
    });
    captureScheduledRun(prepared, status);
    if (failure) {
      const access = failedStage === 'authorization'
        ? await recovery.authorizationNoticeAccess(prepared, checkedAccess)
        : checkedAccess ?? prepared.access;
      if (access) await recovery.deliverOneNotice({ ...noticeInput(prepared), access }, failure.publicError);
      await recovery.reportOperatorIncident(prepared.store, prepared.run.id, failedStage, at);
    } else {
      await closePauseNoticeBestEffort(prepared);
      await recovery.recordCompletedRecovery(prepared, recovered, at);
    }
    return 'completed';
  }
  const creditedBack = await creditBackFailedRun(
    hostedRun(prepared.env, submissionId),
    creditBackReason(cause ?? settlement.failureClass, {
      funding: planFunding(executionInitialData(prepared.envelope).runtimePlan),
      toolCallCount: settlement.toolCallCount,
    }),
  );
  await prepared.workLifecycle?.settleWithoutDelivery({
    terminalDisposition: 'failed',
    safeFailureCode: routineLifecycleFailureCode(settlement.failureClass),
  });
  prepared.run = await prepared.store.transitionRun({
    occurrenceId: prepared.run.id,
    from: ['running'],
    to: 'failed',
    at,
    failureClass: settlement.failureClass,
    publicError: settlement.publicError,
    ...(diagnostic ? { diagnostic } : {}),
    toolCallCount: settlement.toolCallCount,
    ...(prepared.usageRecorder
      ? {
          usageLedgerOperationId: prepared.run.id,
          usageProvenance: 'usage_ledger' as const,
        }
      : {}),
    usageCompleteness: settlement.usage?.completeness ?? 'not_reported',
  });
  captureScheduledRun(prepared, 'failed');
  if (settlement.failureClass !== 'internal_error' ||
      executionInitialData(prepared.envelope).runtimePlan.runtimeModelRoute?.source !== 'native_engine') {
    await recovery.deliverOneNotice(noticeInput(prepared), withCreditedBack(settlement.publicError, creditedBack));
  }
  await recovery.reportOperatorIncident(prepared.store, prepared.run.id, 'execution', at);
  return 'completed';
}

/** A failure that ends the routine's own authority pauses it for a person to restore. */
async function pauseForAuthorityFailure(
  routine: RoutineDefinition,
  failureClass: RoutineFailureClass,
  env: PlatformEnv,
  store: RoutineStore,
): Promise<void> {
  if (!['assignment_missing', 'creator_ineligible', 'channel_ineligible', 'credential_unavailable'].includes(failureClass)) return;
  await Promise.all([
    markRoutineAuthorityNeedsAttention(routine.id, env).catch(() => undefined),
    store.control({
      routineId: routine.id,
      expectedVersion: routine.version,
      action: 'pause',
      actorId: routine.creatorUserId,
      actorClass: 'system',
      reasonCode: failureClass,
      idempotencyKey: `routine:authority-pause:${routine.id}:${routine.version}:${failureClass}`,
    }, 'system').catch(() => undefined),
  ]);
}

function noticeInput(prepared: PreparedExecution) {
  return {
    store: prepared.store,
    runId: prepared.run.id,
    access: prepared.access,
    ...(prepared.workLifecycle ? { workLifecycle: prepared.workLifecycle } : {}),
    threadRecord: prepared.threadRecord,
    now: prepared.clock,
  };
}

/**
 * A routine posts its task row as it delivers. Its run was admitted as a task
 * before its first model request, so its finished output is delivered
 * whatever the post answers.
 */
export async function postDeliveryTaskFee(prepared: PreparedExecution, submissionId: string | undefined): Promise<void> {
  const run = hostedRun(prepared.env, submissionId);
  if (!run || !qualifiesAsTask({ kind: 'scheduled' }, { kind: 'post' })) return;
  await postRunFee({ ...run, tier: 'task', agentId: prepared.access.config.agentId });
}

function captureScheduledRun(
  prepared: PreparedExecution,
  outcome: 'succeeded' | 'no_op' | 'failed',
): void {
  prepared.productTelemetry?.capture({
    event: 'run_completed',
    workspaceId: prepared.routine.workspaceId,
    agentId: prepared.access.config.agentId,
    triggerKind: prepared.routine.triggerKind === 'event' ? 'event' : 'scheduled',
    outcome,
  });
}

function routineRunReviewEnding(
  prepared: PreparedExecution,
  settlement: RoutineAgentSettlementV1,
): RunReviewEnding {
  const { run } = prepared;
  const completed = settlement.outcome === 'completed' ? settlement.result : undefined;
  const returned = (settlement.outcome === 'completed' ? settlement.result.usage : settlement.usage)?.returnedModel;
  const outcome: RunReviewOutcome = run.status === 'succeeded' || run.status === 'no_op' ? run.status
    : settlement.outcome === 'aborted' ? 'stopped' : 'failed';
  const failureClass = settlement.outcome === 'completed' ? run.failureClass : settlement.failureClass;
  const publicError = settlement.outcome === 'completed' ? run.publicError : settlement.publicError;
  return {
    runId: run.canonicalRunId ?? run.id,
    agentId: prepared.access.config.agentId,
    ...(returned ? { model: returned.id.includes('/') ? returned.id : `${returned.provider}/${returned.id}` } : {}),
    // A reattached run carries no Slack rows: it read none.
    ...slackRunReviewConversation({ userId: 'routine', text: prepared.turn.text }, prepared.prompt?.context),
    ...(completed?.message ? { answer: completed.message } : {}),
    outcome,
    ...(failureClass && outcome !== 'succeeded' && outcome !== 'no_op'
      ? { error: { class: failureClass, message: publicError ?? '' } }
      : {}),
    ...(run.startedAt === null ? {} : { admittedAt: run.startedAt }),
  };
}

async function recordUsage(
  prepared: PreparedExecution,
  settlement: RoutineAgentSettlementV1,
  submissionId: string | undefined,
  /** The attempt's write steps, from its tracker (docs/design/run-steps.md); a replayed settlement has none. */
  steps?: RunStepsSummary,
): Promise<void> {
  const usage = settlement.outcome === 'completed' ? settlement.result.usage : settlement.usage;
  const interrupted = settlement.outcome !== 'completed' &&
    (settlement.outcome === 'aborted' || settlement.failureClass === 'deadline_exceeded') &&
    executionInitialData(prepared.envelope).runtimePlan.runtimeModelRoute?.source === 'native_engine';
  await prepared.usageRecorder?.recordTerminal({
    ...(steps ? { steps } : {}),
    // Every observer of one settlement records the same terminal, so none conflicts.
    finishedAt: settlement.settledAt,
    status: settlement.outcome === 'completed' ? 'completed' : interrupted ? 'interrupted' : 'failed',
    ...(usage && usage.inputTokens !== null && usage.outputTokens !== null && usage.totalTokens !== null
      ? { usage: {
          input: usage.inputTokens,
          output: usage.outputTokens,
          cacheRead: usage.cacheReadTokens ?? 0,
          cacheWrite: usage.cacheWriteTokens ?? 0,
          ...(usage.cacheWrite1hTokens ? { cacheWrite1h: usage.cacheWrite1hTokens } : {}),
          totalTokens: usage.totalTokens,
        } }
      : {}),
    ...(usage?.returnedModel ? { returnedModel: usage.returnedModel } : {}),
    ...(usage ? {} : { unknownReason: interrupted ? 'stream_interrupted' : 'provider_request_unknown' }),
    billingRunId: submissionId,
  });
}

class RoutinePersistenceTracker {
  private readonly startedAt = performance.now();
  private readonly usageEvents: UsagePersistenceEvent[] = [];
  private workLinked = false;
  private workGap = false;
  private emitted = false;

  constructor(private readonly options: {
    usageEnabled: boolean;
    workExpected: boolean;
    sink: RoutinePersistenceTelemetrySink;
  }) {}

  recordUsage(event: UsagePersistenceEvent): void {
    this.usageEvents.push(event);
  }

  linkWork(): void {
    this.workLinked = true;
  }

  recordWorkGap(): void {
    this.workGap = true;
  }

  emit(run: Pick<RoutineRun, 'canonicalRunId' | 'id' | 'status'>, submissionId?: string): void {
    if (this.emitted) return;
    this.emitted = true;
    const usage = this.usageOutcome();
    const work = !this.options.workExpected
      ? 'not_linked' as const
      : this.workLinked && !this.workGap
        ? 'recorded' as const
        : 'unrepaired' as const;
    const outcome: RoutinePersistenceSummary['outcome'] =
      usage === 'unrepaired' || work === 'unrepaired'
        ? 'unrepaired'
        : usage === 'repaired'
          ? 'repaired'
          : 'recorded';
    emitRoutinePersistenceTelemetry({
      run, submissionId,
      phase: work === 'unrepaired'
        ? 'work'
        : usage === 'repaired' || usage === 'unrepaired'
          ? 'repair'
          : 'terminal',
      outcome,
      usage,
      work,
      durationMs: performance.now() - this.startedAt,
    }, this.options.sink);
  }

  private usageOutcome(): RoutinePersistenceSummary['usage'] {
    if (!this.options.usageEnabled) return 'disabled';
    if (this.usageEvents.some((event) => event.phase === 'repair' && event.outcome === 'recorded')) {
      return 'repaired';
    }
    const admission = this.usageEvents.findLast((event) => event.phase === 'admission');
    const terminal = this.usageEvents.findLast((event) => event.phase === 'terminal');
    return admission?.outcome === 'recorded' && terminal?.outcome === 'recorded'
      ? 'recorded'
      : 'unrepaired';
  }
}

async function routineResult(reply: AgentReply, run: RoutineRun, routine: RoutineDefinition) {
  const values = reply.data[ROUTINE_RESULT_DATA_NAME] ?? [];
  if (values.length !== 1) {
    throw new RoutineRuntimeError('result_invalid', 'The routine did not produce one valid structured result.');
  }
  const parsed = v.safeParse(RoutineModelResultSchema, values[0]);
  if (!parsed.success) {
    throw new RoutineRuntimeError('result_invalid', 'The routine did not produce a valid structured result.');
  }
  const normalized = normalizeRoutineModelResult(parsed.output, run, routine);
  let artifacts: SlackArtifactReceipt[];
  try {
    artifacts = parseSlackArtifactReceipts(reply.data[SLACK_ARTIFACT_RECEIPTS_DATA_NAME]);
  } catch {
    throw new RoutineRuntimeError('result_invalid', 'The routine staged files without a valid receipt.');
  }
  // Only a post carries components: a run that posts nothing leaves its buttons unposted.
  const components = normalized.status === 'succeeded'
    ? (await import('./post-components.ts')).placeRoutineResultComponents(reply.data, routinePostNumbers(parsed.output))
    : {};
  return {
    ...normalized,
    message: resolveFileDeliveryText(normalized.message, reply.data[FILE_DELIVERY_DATA_NAME]),
    ...(artifacts.length > 0 && normalized.status === 'succeeded' ? { artifacts } : {}),
    ...components,
  };
}

export function routineUsageFromAgentReply(
  reply: AgentReply,
  requestedModel: string,
): RoutineAgentUsageV1 {
  const metadata = responseMetadata(reply);
  if (!metadata) {
    return {
      requestedModel,
      returnedModel: null,
      inputTokens: null,
      outputTokens: null,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      totalTokens: null,
      completeness: 'not_reported',
    };
  }
  const reported = metadata.usage;
  const completeness = reported.input === 0 && reported.output === 0 && reported.totalTokens === 0
    ? 'not_reported'
    : 'complete';
  return {
    requestedModel: metadata.requestedModel,
    returnedModel: metadata.returnedModel ?? null,
    inputTokens: completeness === 'complete' ? reported.input : null,
    outputTokens: completeness === 'complete' ? reported.output : null,
    cacheReadTokens: completeness === 'complete' ? reported.cacheRead : null,
    cacheWriteTokens: completeness === 'complete' ? reported.cacheWrite : null,
    ...(completeness === 'complete' && reported.cacheWrite1h
      ? { cacheWrite1hTokens: reported.cacheWrite1h }
      : {}),
    totalTokens: completeness === 'complete' ? reported.totalTokens : null,
    completeness,
  };
}

function responseMetadata(reply: AgentReply): ChickpeaResponseMetadata | undefined {
  const value = reply.metadata?.[CHICKPEA_RESPONSE_METADATA_KEY];
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const usage = record.usage;
  if (
    record.schemaVersion !== 1 ||
    typeof record.requestedModel !== 'string' ||
    !usage || typeof usage !== 'object' || Array.isArray(usage)
  ) return undefined;
  const counts = usage as Record<string, unknown>;
  if (![counts.input, counts.output, counts.totalTokens].every(isTokenCount)) return undefined;
  const returned = record.returnedModel;
  const returnedModel = returned && typeof returned === 'object' && !Array.isArray(returned) &&
    typeof (returned as Record<string, unknown>).provider === 'string' &&
    typeof (returned as Record<string, unknown>).id === 'string'
      ? {
          provider: (returned as Record<string, string>).provider!,
          id: (returned as Record<string, string>).id!,
        }
      : undefined;
  return {
    schemaVersion: 1,
    requestedModel: record.requestedModel,
    usage: {
      input: counts.input as number,
      output: counts.output as number,
      cacheRead: isTokenCount(counts.cacheRead) ? counts.cacheRead : 0,
      cacheWrite: isTokenCount(counts.cacheWrite) ? counts.cacheWrite : 0,
      ...(isTokenCount(counts.cacheWrite1h) && counts.cacheWrite1h > 0
        ? { cacheWrite1h: counts.cacheWrite1h }
        : {}),
      totalTokens: counts.totalTokens as number,
    },
    ...(returnedModel ? { returnedModel } : {}),
  };
}

function boundedReceipt(receipt: DispatchReceipt): RoutineAgentReceiptV1 {
  return {
    submissionId: receipt.submissionId,
    acceptedAt: receipt.acceptedAt,
    ...(receipt.uid ? { uid: receipt.uid } : {}),
    ...(receipt.deduplicated ? { deduplicated: true } : {}),
  };
}

function runtimeFailure(
  error: unknown,
  externalOutcomeMayBeUnknown: boolean,
  refusal?: import('./engine-report.ts').OccurrenceRefusal,
  provider?: 'Claude' | 'ChatGPT',
  cause?: RunFailure['cause'],
): { failureClass: RoutineFailureClass; publicError: string } {
  if (error instanceof RoutineSupersededError) {
    return { failureClass: 'internal_error', publicError: 'The routine occurrence was superseded.' };
  }
  if (externalOutcomeMayBeUnknown) {
    return {
      failureClass: 'unknown_external_outcome',
      publicError: 'The routine stopped after a tool call with an outcome that may require inspection.',
    };
  }
  if (refusal === 'member_inactive') {
    return { failureClass: 'creator_ineligible', publicError: 'The schedule Runs as member is no longer active.' };
  }
  if (refusal === 'agent_changed') {
    return { failureClass: 'assignment_missing', publicError: 'The schedule Agent is unavailable.' };
  }
  if (refusal === 'capacity') {
    return SUBSCRIPTION_BUSY;
  }
  if (refusal === 'renewal_failed') {
    return { failureClass: 'tool_failed', publicError: 'Chickpea could not renew the ChatGPT sign-in in time.' };
  }
  if (refusal === 'plan_limit') {
    // Only the winning occurrence's durable limit report establishes a
    // refusal. Flue's message distinguishes owner hours from a provider cap.
    let hours: number | undefined;
    if (error instanceof AgentRunError) errorChainIncludes(error, link => {
      if (typeof link.message === 'string') hours = monthlyHoursFromMessage(link.message);
      return hours !== undefined;
    });
    return { failureClass: 'spend_limited', publicError: hours ? monthlyHoursText(hours, 'run')
      : provider ? `This workspace's ${provider} subscription has reached its usage limit. It works again when the limit resets.`
      : 'The routine could not complete safely.' };
  }
  if (refusal === 'route_changed' || error instanceof ModelRouteUnavailableError) {
    return { failureClass: 'tool_failed', publicError: 'The model provider needs setup before this routine can run.' };
  }
  const model = modelProblem(error);
  if (model) {
    return { failureClass: 'tool_failed', publicError: model === 'model_unsupported'
      ? "The Agent's model is not available. Choose another model for the Agent."
      : model === 'model_connection_unread' ? 'The model provider could not be reached before this routine ran.'
      : 'The model provider needs setup before this routine can run.' };
  }
  // A routine's public error is shown where Slack does not format dates, so the time is written in UTC.
  const dailyLimit = dailyLimitOf(error);
  if (dailyLimit) return { failureClass: 'spend_limited', publicError: dailyLimitText(dailyLimit, 'utc') };
  const exhausted = outOfUsageOf(error);
  if (exhausted) {
    const task = TASK_LIMITS.find(limit => limit.kind === exhausted.cause?.kind);
    return { failureClass: 'spend_limited', publicError: task?.publicError ?? CREDITS_EXHAUSTED_TEXT };
  }
  if (cause === 'context_too_long') {
    return { failureClass: 'tool_failed',
      publicError: 'This run turned up more than the selected model can read at once. Ask for less in each run, or choose another model.' };
  }
  if (error instanceof RoutineRuntimeError) {
    return { failureClass: error.failureClass, publicError: error.publicError };
  }
  if (error instanceof AgentRunError) {
    return { failureClass: 'tool_failed', publicError: 'The routine could not complete safely.' };
  }
  return { failureClass: 'tool_failed', publicError: 'The routine could not complete safely.' };
}

async function failUnsettledRun(
  store: RoutineStore,
  occurrenceId: string,
  failureClass: RoutineFailureClass,
  publicError: string,
  at: number,
  diagnostic?: RunFailure,
): Promise<void> {
  const run = await store.getRun(occurrenceId);
  if (!run) return;
  if (!['admitting', 'running'].includes(run.status)) return;
  await store.transitionRun({
    occurrenceId: run.id,
    from: [run.status],
    to: 'failed',
    at,
    failureClass,
    publicError,
    ...(diagnostic ? { diagnostic } : {}),
  });
}

export interface SkipReason {
  readonly failureClass: RoutineFailureClass;
  readonly publicError: string;
  readonly skipReason: string;
}

/**
 * An occurrence the installation's admission refused, before or during its
 * attempt: skipped, with no notice and no failure counted. Like any skipped
 * occurrence of a one-time routine, it completes that routine unrun. A host
 * cancelling an installation's pending work skips its occurrences with this
 * too (state/pending-work.ts), so members see one wording either way.
 */
export const REFUSED_SKIP: SkipReason = {
  failureClass: 'policy_denied',
  publicError: 'The workspace was not admitted to run this occurrence.',
  skipReason: 'installation_not_admitted',
};

/** An event run with no event left to read. Its trigger did nothing wrong. */
const EVENT_GONE_SKIP: SkipReason = {
  failureClass: 'internal_error',
  publicError: 'The event this run was started for is no longer kept.',
  skipReason: 'event_not_kept',
};

/** A run whose source is not its routine's kind. No current store makes one. */
const SOURCE_MISMATCH_SKIP: SkipReason = {
  failureClass: 'policy_denied',
  publicError: 'This run was not started the way its routine allows.',
  skipReason: 'trigger_source_mismatch',
};

/**
 * A dispatched attempt the deployment keyring stopped: skipped like a
 * refusal, never the routine's failure. Its submission has failed, so it
 * cannot wait for the keyring as an undispatched occurrence does; a
 * one-time routine's only occurrence skipped this way completes the routine
 * unrun, with no notice.
 */
const KEYRING_UNAVAILABLE_SKIP: SkipReason = {
  failureClass: 'credential_unavailable',
  publicError: 'The deployment\'s credentials were temporarily unavailable.',
  skipReason: 'keyring_unavailable',
};

/** Skip an occurrence that has not settled; one already terminal is left as it is. */
async function skipRun(
  store: RoutineStore,
  occurrenceId: string,
  at: number,
  reason: SkipReason,
  diagnostic?: RunFailure,
): Promise<RoutineRun | undefined> {
  const run = await store.getRun(occurrenceId);
  if (!run || (run.status !== 'admitting' && run.status !== 'running')) return;
  return store.transitionRun({ occurrenceId: run.id, from: [run.status], to: 'skipped', at, ...reason, ...(diagnostic ? { diagnostic } : {}) });
}

/**
 * Stop a refused occurrence's dispatched attempt that has not settled. Only
 * its envelope and receipt are needed, so this happens before preparing the
 * occurrence again, which can fail once the installation has ended.
 */
async function abortRefusedAttempt(
  run: RoutineRun,
  admission: RoutineAdmissionAttempt,
  handle: AgentInstanceHandle | undefined,
): Promise<void> {
  const receipt = admission.flueAgentReceipt;
  if (!receipt || !run.flueAgentEnvelope || run.flueAgentSettlement) return;
  const attempt = handle ?? init(
    (await import('../agents/routine-execution.ts')).ChickpeaRoutineExecution,
    { id: run.flueAgentEnvelope.instanceId, ...(receipt.uid ? { uid: receipt.uid } : {}) },
  );
  await attempt.abort().catch(() => {
    console.warn('[chickpea] a refused routine attempt could not be stopped; its next model request is refused');
  });
}

/**
 * How a refused attempt's Work execution settles, whether or not it could be
 * prepared again: one dispatched may have reached the model, and what it did
 * there is never read; one never dispatched submitted nothing.
 */
function refusedExecutionSettlement(dispatched: boolean) {
  return dispatched
    ? { outcome: 'ambiguous' as const, rawStatus: 'flue_ambiguous' }
    : { outcome: 'not_submitted' as const, rawStatus: 'model_not_invoked' };
}

/**
 * Settle what an earlier preparation of a refused occurrence opened when
 * preparing it again fails, as it does once the installation has ended and
 * access no longer resolves: its Work execution settles and its Run is
 * skipped, and its usage terminal is recorded with spend unknown. Each part
 * is best effort, one already settled is left as it is, and one left open
 * is reported as unrepaired, as a prepared occurrence's gaps are. A host
 * cancelling an installation's pending work settles each running occurrence
 * it skips this way too (state/pending-work.ts).
 */
export async function settleRefusedWithoutPreparation(
  input: {
    env: PlatformEnv;
    run: RoutineRun;
    admission: RoutineAdmissionAttempt;
    attempt: number;
  },
  dependencies: Pick<
    RoutineExecutionDependencies,
    'now' | 'usageRecordingEnabled' | 'usageStore' | 'workStore' | 'persistenceTelemetrySink'
  >,
): Promise<void> {
  const { env, run, admission, attempt } = input;
  const now = dependencies.now ?? Date.now;
  const usageEnabled = dependencies.usageRecordingEnabled ?? usageRuntimeRecordingEnabled(env);
  const persistence = new RoutinePersistenceTracker({
    usageEnabled,
    workExpected: Boolean(run.canonicalRunId),
    sink: dependencies.persistenceTelemetrySink ?? console,
  });
  let execution: RunExecutionRecord | undefined;
  if (run.canonicalRunId) {
    const workStore = dependencies.workStore ?? getWorkStore(env);
    try {
      // One never opened when the attempt was prepared was a gap then, and is reported as one.
      execution = await workStore.getRunExecution(shadowRunExecutionId(run.canonicalRunId as RunId, attempt));
      if (execution) {
        await settleRefusedWork(workStore, execution, admission.flueAgentReceipt, now());
        persistence.linkWork();
      }
    } catch {
      persistence.recordWorkGap();
    }
  }
  if (usageEnabled && admission.attemptId) {
    const executionId = `exec:${run.id}:${admission.attemptId}`;
    const recorded = await recordRoutineTerminalWithoutRecorder({
      store: dependencies.usageStore ?? getUsageStore(env),
      operationId: run.id,
      executionId,
      ...(execution ? { runExecutionId: execution.id } : {}),
      billingRunId: admission.flueAgentReceipt?.submissionId,
      status: 'failed',
      unknownReason: 'provider_request_unknown',
      at: now(),
      platformEnv: env,
    }).catch(() => false);
    // An operation with its terminal was admitted when the attempt was prepared.
    for (const phase of ['admission', 'terminal'] as const) {
      persistence.recordUsage({ phase, outcome: recorded ? 'recorded' : 'failed', executionId });
    }
  }
  persistence.emit({ id: run.id, canonicalRunId: run.canonicalRunId ?? null, status: 'skipped' }, admission.flueAgentReceipt?.submissionId);
}

/** Settle a refused occurrence's Work execution by its id, then skip its Run. */
async function settleRefusedWork(
  store: WorkStore,
  execution: RunExecutionRecord,
  receipt: RoutineAgentReceiptV1 | null,
  at: number,
): Promise<void> {
  if (execution.outcome === 'pending') {
    // An execution whose route was never recorded can only settle unsubmitted.
    const { outcome, rawStatus } = refusedExecutionSettlement(
      receipt !== null && execution.modelInvocationStatus !== 'not_invoked',
    );
    await store.settleRunExecution({
      executionId: execution.id,
      fencingToken: execution.fencingToken,
      outcome,
      modelInvocationStatus: outcome === 'ambiguous' ? 'settled' : 'not_invoked',
      rawSettlementRef: opaqueId('settlement', `${execution.id}:${rawStatus}`),
      rawSettlementStatus: rawStatus,
      safeFailureCode: routineLifecycleFailureCode(REFUSED_SKIP.failureClass),
      ...(receipt ? { flueSubmissionRef: opaqueId('fluesubmission', receipt.submissionId) } : {}),
      finishedAt: at,
    });
  }
  const workRun = await store.getRun(execution.runId);
  if (!workRun || workRun.status === 'settled') return;
  await store.settleRunWithoutDelivery({
    runId: execution.runId,
    fencingToken: execution.fencingToken,
    terminalDisposition: 'skipped',
    safeFailureCode: REFUSED_SKIP.skipReason,
    settledAt: at,
  });
}

/** Skip a prepared occurrence that ends without a result to post, settling its Work first. */
async function skipWithoutResult(
  prepared: PreparedExecution,
  reason: SkipReason,
  at: number,
  diagnostic?: RunFailure,
): Promise<RoutineExecutionOutcome> {
  await prepared.workLifecycle?.settleWithoutDelivery({
    terminalDisposition: 'skipped',
    safeFailureCode: reason.skipReason,
  });
  prepared.run = await skipRun(prepared.store, prepared.run.id, at, reason, diagnostic) ?? prepared.run;
  return 'completed';
}

/** A run that succeeds after an out-of-usage pause edits the pause's notice. */
async function closePauseNoticeBestEffort(prepared: PreparedExecution): Promise<void> {
  try {
    const { closeRoutinePauseNotice } = await import('./pause-notice.ts');
    await closeRoutinePauseNotice(prepared);
  } catch {
    console.warn('[chickpea] A routine\'s out-of-usage notice could not be edited');
  }
}

function isLocalReadInterruption(error: unknown): boolean {
  return error instanceof DOMException && (error.name === 'TimeoutError' || error.name === 'AbortError');
}

function isTokenCount(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function routineLifecycleFailureCode(failureClass: RoutineFailureClass): string {
  const normalized = failureClass.replace(/[^a-z0-9_]/g, '_');
  return normalized.length >= 3 && normalized.length <= 63 ? normalized : 'routine_failed';
}

function routineModelLabel(
  returnedModel: { provider: string; id: string } | null,
  requestedModel: string,
): string {
  if (!returnedModel) return canonicalRuntimeModel(requestedModel);
  return canonicalRuntimeModel(
    returnedModel.id.includes('/')
      ? returnedModel.id
      : `${returnedModel.provider}/${returnedModel.id}`,
  );
}

class RoutineSupersededError extends CoreError {}
import { FILE_DELIVERY_DATA_NAME, resolveFileDeliveryText } from '../slack/file-delivery-completion.ts';
