/**
 * How a scheduled run recovers once its agent has replied, or could not be
 * reached: the one heartbeat that reads it, delivery of its saved result with
 * a read back of a post whose outcome is unknown, the check that gates the
 * post, the occurrence's one notice, and content-free recovery events and
 * operator incidents. Loaded on first use (routines/execution.ts).
 */
import { isStateStoreDisconnect } from '../config/cf-state-proxies.ts';
import { getSlackStateStore } from '../config/state-backend.ts';
import { isCredentialKeyringUnavailable } from '../slack/credential-keyring.ts';
import { isRetryableDependencyFailure } from '../slack/transport/types.ts';
import { canonicalSlackReplyText } from '../slack/message-format.ts';
import { recordedArtifactFiles } from '../slack/public-context.ts';
import type { ShadowWorkLifecycle } from '../work/lifecycle.ts';
import {
  deliverRoutineFailureNotice,
  deliverRoutineRecoveryNotice,
  deliverRoutineResult,
  recordRoutinePost,
  routineAfterDelivered,
  routineDeliveryFailure,
  routineResultPost,
  RoutineDeliveryBusyError,
  RoutineDeliveryDeferredError,
  routineSlackClient,
  type RoutineThreadRecord,
} from './delivery.ts';
import {
  assertRoutineReattachmentAttribution,
  postDeliveryTaskFee,
  type PreparedExecution,
} from './execution.ts';
import { ROUTINE_LIMITS } from './limits.ts';
import type {
  RoutineOperatorIncident,
  RoutineOperatorIncidentKind,
  RoutineRecoveryEvent,
  RoutineRecoveryOutcome,
  RoutineRecoveryStage,
  RoutineSideEffectSummary,
} from './recovery-types.ts';
import { deliveryRecoveryDeadlineAt } from './recovery-window.ts';
import { RoutineRuntimeError, type RoutineRuntimeAccess } from './runtime.ts';
import { routineOccurrenceRunKey } from './schedule-signal.ts';
import type { RoutineSideEffectTracker } from './side-effects.ts';
import type {
  RoutineAgentSettlementV1,
  RoutineFailureClass,
  RoutineRun,
  RoutineStore,
} from './types.ts';

export { deliveryRecoveryDeadlineAt };

export type IncidentStage = 'admission' | 'execution' | 'authorization' | 'delivery' | 'readback';

type SavedResultDelivery =
  | { kind: 'resumable' }
  | { kind: 'delivered' | 'unchanged'; recovered: boolean }
  | { kind: 'failed'; failure: RoutineRuntimeError; stage: IncidentStage; recovered: boolean };

/**
 * Deliver a saved result, once, inside its recovery window. A post whose
 * outcome went unknown is read back first: found, it is reconciled; proven
 * absent, it is posted again (at most ROUTINE_LIMITS.maxDeliveryAttempts
 * claims); otherwise the run waits, and never posts blind. Live access, the
 * run's attribution and its memory lease are checked just before posting:
 * an outage waits, a revocation withholds the result.
 */
export async function deliverSavedResult(
  prepared: PreparedExecution,
  settlement: Extract<RoutineAgentSettlementV1, { outcome: 'completed' }>,
  submissionId: string | undefined,
): Promise<SavedResultDelivery> {
  const clock = prepared.clock;
  const store = prepared.store;
  const deadline = deliveryRecoveryDeadlineAt(prepared.run);
  const open = () => clock() < deadline;
  let run = prepared.run;
  let recovered = false;
  let retriedFromUnknown = false;
  if (run.deliveryStatus === 'delivered') return { kind: 'delivered', recovered };
  if (run.deliveryStatus === 'leased') {
    // A concurrent post may still be in flight. Keep its lease intact.
    if ((run.deliveryLeaseUntil ?? Infinity) > clock()) return { kind: 'resumable' };
    run = prepared.run = await store.recordDelivery({
      occurrenceId: run.id, outcome: 'unknown', at: clock(), failureClass: 'delivery_unknown',
    });
  }
  if (run.deliveryStatus === 'unknown') {
    const { readBackOwnPost } = await import('./day-post.ts');
    const found = await readBackOwnPost(resultDeliveryInput(prepared, settlement, prepared.access, submissionId), routineSlackClient(prepared.access))
      .catch(() => 'unavailable' as const);
    if (found !== 'absent' && found !== 'unavailable') {
      run = prepared.run = await store.reconcileDelivery({
        occurrenceId: run.id, at: clock(), outcome: 'delivered', channelId: prepared.routine.channelId, messageTs: found,
      });
      await reconcileRoutineResult(resultDeliveryInput(prepared, settlement, prepared.access, submissionId), found);
      await recordRecovery(store, run, 'readback', 'ack_lost', 'reconciled', clock());
      return { kind: 'delivered', recovered: true };
    }
    if (found === 'absent' && (run.deliveryAttempts ?? 0) < ROUTINE_LIMITS.maxDeliveryAttempts && open()) {
      try {
        run = prepared.run = await store.resetUnpostedDelivery({ occurrenceId: run.id, at: clock() });
      } catch {
        return { kind: 'resumable' };
      }
      await recordRecovery(store, run, 'readback', 'post_absent', 'retried', clock());
      recovered = true;
      retriedFromUnknown = true;
    } else if (found === 'unavailable' && open()) {
      await recordRecovery(store, run, 'readback', 'readback_unavailable', 'deferred', clock());
      return { kind: 'resumable' };
    } else {
      return {
        kind: 'failed', stage: 'readback', recovered,
        failure: found === 'absent'
          ? new RoutineRuntimeError('internal_error', 'Slack did not take the scheduled post within its delivery window.')
          : routineDeliveryFailure('delivery_unknown'),
      };
    }
  }
  if (run.deliveryStatus === 'failed') {
    const prior = run.failureClass;
    return {
      kind: 'failed', stage: 'delivery', recovered,
      failure: routineDeliveryFailure(
        prior === 'direct_thread_unavailable' || prior === 'channel_destination_unavailable' ||
        prior === 'slack_rate_limited' ? prior : 'delivery_unknown',
      ),
    };
  }
  const authorization = await authorizeDelivery(prepared);
  if (authorization.kind === 'transient') {
    if (open()) {
      await recordRecovery(store, run, authorization.stage, authorization.reason, 'deferred', clock());
      return { kind: 'resumable' };
    }
    return {
      kind: 'failed', stage: 'authorization', recovered,
      failure: new RoutineRuntimeError('slack_rate_limited', 'Chickpea could not verify access to post this run before its delivery window ended.'),
    };
  }
  if (authorization.kind === 'revoked') {
    return { kind: 'failed', stage: 'authorization', recovered, failure: authorization.failure };
  }
  // The check gates the post; the post speaks as this attempt's access does, and
  // respeaks once if that bot is no longer there (a Channel's access does not fence the speaker).
  let failure: RoutineRuntimeError | undefined;
  let unchanged = false;
  try {
    unchanged = await deliverRoutineResult({
      ...resultDeliveryInput(prepared, settlement, prepared.access, submissionId),
      // A retry after an unknown post leaves the Work ledger's own record of that post as it is.
      ...(prepared.workLifecycle && !retriedFromUnknown ? { workLifecycle: prepared.workLifecycle } : {}),
      retryRateLimited: open() && (run.deliveryAttempts ?? 0) + 1 < ROUTINE_LIMITS.maxDeliveryAttempts,
    }, prepared.access.client) === undefined;
  } catch (error) {
    // Another run of the report date is posting: post after it.
    if (error instanceof RoutineDeliveryBusyError) {
      if (open()) return { kind: 'resumable' };
      failure = new RoutineRuntimeError('internal_error', 'Another run of this schedule was still posting when its delivery window ended.');
    } else if (error instanceof RoutineDeliveryDeferredError) {
      await recordRecovery(store, run, 'delivery', 'slack_rate_limited', 'deferred', clock());
      return { kind: 'resumable' };
    } else if (!(error instanceof RoutineRuntimeError)) {
      throw error;
    } else if (error.failureClass === 'delivery_unknown' && open()) {
      // Slack may have taken it: read it back on a later heartbeat, never post blind.
      await recordRecovery(store, run, 'delivery', 'ack_lost', 'deferred', clock());
      return { kind: 'resumable' };
    } else {
      failure = error;
    }
  }
  run = prepared.run = await store.getRun(run.id) ?? run;
  if (unchanged) return { kind: 'unchanged', recovered };
  // The receipt is authoritative even if a later bookkeeping callback failed.
  if (run.deliveryStatus === 'delivered') return { kind: 'delivered', recovered };
  const prior = run.failureClass;
  return {
    kind: 'failed', stage: 'delivery', recovered,
    failure: failure ?? routineDeliveryFailure(
      prior === 'direct_thread_unavailable' || prior === 'channel_destination_unavailable' ||
      prior === 'slack_rate_limited' ? prior : 'delivery_unknown',
    ),
  };
}

function resultDeliveryInput(
  prepared: PreparedExecution,
  settlement: Extract<RoutineAgentSettlementV1, { outcome: 'completed' }>,
  access: RoutineRuntimeAccess,
  submissionId: string | undefined,
) {
  return {
    store: prepared.store, run: prepared.run, routine: prepared.routine,
    access, message: settlement.result.message,
    changeKeyHash: settlement.result.changeKeyHash,
    ...(settlement.result.artifacts ? { artifacts: settlement.result.artifacts } : {}),
    ...(settlement.result.components
      ? { components: { value: settlement.result.components, state: () => getSlackStateStore(prepared.env) } }
      : {}),
    threadRecord: prepared.threadRecord,
    respeak: prepared.resolveAccess,
    beforePost: () => postDeliveryTaskFee(prepared, submissionId),
    readBack: prepared.dayPost,
    now: prepared.clock,
  };
}

/**
 * Settle a result the run's read back found in Slack after its acknowledgement
 * was lost, as its post would have: its thread record and its components'
 * surfaces. Best effort; the post stands either way.
 */
async function reconcileRoutineResult(
  input: Parameters<typeof deliverRoutineResult>[0],
  messageTs: string,
): Promise<void> {
  try {
    const { message, completedFiles, post } = await routineResultPost(input);
    await recordRoutinePost(input.threadRecord, input.routine, input.access.config.agentId, {
      channelId: input.routine.channelId,
      messageTs,
      text: canonicalSlackReplyText(input.message, 'markdown'),
      ...recordedArtifactFiles(completedFiles),
    });
    await routineAfterDelivered(input, post, message).afterDelivered?.({
      messageTs, client: routineSlackClient(input.access), access: input.access, textOnly: false,
    });
  } catch {
    console.warn('[chickpea] a scheduled post read back was not recorded in its thread');
  }
}

type DeliveryAuthorization =
  | { kind: 'authorized'; access: RoutineRuntimeAccess }
  | { kind: 'transient'; stage: 'access' | 'memory_lease'; reason: string }
  | { kind: 'revoked'; failure: RoutineRuntimeError };

/**
 * Whether the saved result may still be posted: live access as Slack and the
 * store say now, the run's admitted attribution and privacy fence, and the
 * memory delivery lease. Reads no Slack history. An answer that did not come
 * is transient; a definite one that differs withholds the result.
 */
async function authorizeDelivery(prepared: PreparedExecution): Promise<DeliveryAuthorization> {
  let access: RoutineRuntimeAccess;
  try {
    access = await prepared.resolveAccess();
  } catch (error) {
    if (isTransientVerification(error) || !(error instanceof RoutineRuntimeError)) {
      return { kind: 'transient', stage: 'access', reason: transientReason(error) };
    }
    return { kind: 'revoked', failure: error };
  }
  try {
    assertRoutineReattachmentAttribution(prepared.run, prepared.envelope, access);
  } catch (error) {
    return { kind: 'revoked', failure: error as RoutineRuntimeError };
  }
  try {
    const validate = prepared.prompt?.validateMemoryLease ?? await prepared.prepareMemoryLease(access);
    if (!(await validate())) {
      return { kind: 'revoked', failure: new RoutineRuntimeError('access_denied', 'Channel access changed while the routine was running.') };
    }
  } catch (error) {
    if (isTransientVerification(error)) return { kind: 'transient', stage: 'memory_lease', reason: transientReason(error) };
    return { kind: 'revoked', failure: new RoutineRuntimeError('access_denied', 'Channel access changed while the routine was running.') };
  }
  return { kind: 'authorized', access };
}

/** A verification Slack or a store did not answer: it proves nothing about access. */
export function isTransientVerification(error: unknown): boolean {
  return (error instanceof RoutineRuntimeError && error.failureClass === 'slack_rate_limited') ||
    isRetryableDependencyFailure(error) || isStateStoreDisconnect(error) || isCredentialKeyringUnavailable(error);
}

export function transientReason(error: unknown): string {
  if (error instanceof RoutineRuntimeError && error.failureClass === 'slack_rate_limited') return 'slack_rate_limited';
  if (isStateStoreDisconnect(error)) return 'state_store_disconnected';
  if (isCredentialKeyringUnavailable(error)) return 'keyring_unavailable';
  if (isRetryableDependencyFailure(error)) return 'dependency_unavailable';
  return 'access_unavailable';
}

/**
 * The run's one lease as the heartbeat reading its agent. A store that cannot
 * answer never blocks the run: it is read as claimed, as before leases.
 */
export class RoutineObservation {
  claimed = false;
  private timer: ReturnType<typeof setInterval> | undefined;
  private readonly owner: string;

  constructor(
    private readonly store: RoutineStore,
    private readonly occurrenceId: string,
    private readonly now: () => number,
    owner?: string,
  ) {
    this.owner = owner ?? `observer_${crypto.randomUUID().replaceAll('-', '')}`;
  }

  async claim(): Promise<'claimed' | 'held' | 'superseded'> {
    const at = this.now();
    const outcome = await this.store.claimRunningObservation({
      occurrenceId: this.occurrenceId, owner: this.owner, at, leaseUntil: at + ROUTINE_LIMITS.observationLeaseMs,
    }).catch(() => 'claimed' as const);
    this.claimed = outcome === 'claimed';
    return outcome;
  }

  /** Renew the lease while the agent is read, which may take minutes. */
  renewWhile(): void {
    if (!this.claimed || this.timer) return;
    this.timer = setInterval(() => {
      const at = this.now();
      void this.store.renewRunningObservation({
        occurrenceId: this.occurrenceId, owner: this.owner, at, leaseUntil: at + ROUTINE_LIMITS.observationLeaseMs,
      }).catch(() => undefined);
    }, ROUTINE_LIMITS.observationRenewMs);
    // Renewal never keeps a Node process alive on its own: a read that never ends lets its lease lapse.
    (this.timer as { unref?: () => void }).unref?.();
  }

  stopRenewing(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  async release(): Promise<void> {
    this.stopRenewing();
    if (!this.claimed) return;
    this.claimed = false;
    await this.store.releaseRunningObservation({ occurrenceId: this.occurrenceId, owner: this.owner }).catch(() => undefined);
  }
}

/** What the run changed outside Chickpea; a ledger that cannot be read leaves each observed write uncertain. */
export async function summarizeSideEffects(
  tracker: RoutineSideEffectTracker | undefined,
  prepared: PreparedExecution,
): Promise<RoutineSideEffectSummary> {
  if (!tracker) return { confirmedWrites: 0, uncertainWrites: 0, categories: [] };
  try {
    return await tracker.summarize(prepared.settings, routineOccurrenceRunKey(prepared.run.id));
  } catch {
    const calls = tracker.toolCallCount;
    return calls > 0
      ? { confirmedWrites: 0, uncertainWrites: 1, categories: ['unverified'], uncertainCategories: ['unverified'] }
      : { confirmedWrites: 0, uncertainWrites: 0, categories: [] };
  }
}

export async function recordRecovery(
  store: RoutineStore,
  run: Pick<RoutineRun, 'id' | 'routineId'>,
  stage: RoutineRecoveryStage,
  reason: string,
  outcome: RoutineRecoveryOutcome,
  at: number,
): Promise<void> {
  const event = { occurrenceId: run.id, routineId: run.routineId, stage, reason, outcome, at };
  emitRoutineRecoveryTelemetry({ ...event, createdAt: at });
  const recorded = await store.recordRecoveryEvent(event).catch(() => undefined);
  if (recorded?.incident) emitRoutineOperatorIncidentTelemetry(recorded.incident);
}

/** A run that delivered after any deferral, read back or retry counts as recovered. */
export async function recordCompletedRecovery(prepared: PreparedExecution, recoveredNow: boolean, at: number): Promise<void> {
  const earlier = recoveredNow ? [] : await prepared.store.listRecoveryEvents({ occurrenceId: prepared.run.id, limit: 1 })
    .catch(() => []);
  if (recoveredNow || earlier.length > 0) {
    await recordRecovery(prepared.store, prepared.run, 'delivery', 'completed', 'recovered', at);
  }
}

const CUSTOMER_BLOCKERS = new Set<RoutineFailureClass>([
  'creator_ineligible', 'channel_ineligible', 'assignment_missing', 'access_denied',
  'channel_destination_unavailable', 'direct_thread_unavailable', 'spend_limited',
]);
const PLATFORM_MISSES = new Set<RoutineFailureClass>([
  'deadline_exceeded', 'slack_rate_limited', 'delivery_unknown', 'internal_error',
  'workflow_interrupted', 'admission_unknown', 'capacity_limited',
]);

/**
 * One operator incident for an occurrence that ended on Chickpea's side or on
 * an external write it could not confirm. A blocker the customer clears, and a
 * task failure that leaves the schedule on, open none.
 */
export async function reportOperatorIncident(
  store: RoutineStore,
  occurrenceId: string,
  stage: IncidentStage,
  at: number,
): Promise<void> {
  try {
    const run = await store.getRun(occurrenceId);
    const failure = run?.failureClass;
    if (!run || run.status !== 'failed' || !failure || CUSTOMER_BLOCKERS.has(failure)) return;
    const routine = await store.getRoutine(run.routineId);
    const effects = run.sideEffects ?? run.flueAgentSettlement?.sideEffects;
    const kind: Exclude<RoutineOperatorIncidentKind, 'repeated_recoveries'> | undefined =
      failure === 'unknown_external_outcome' || (effects?.uncertainWrites ?? 0) > 0 ? 'uncertain_external_effect'
        : PLATFORM_MISSES.has(failure) ? 'delivery_failed_after_recovery'
        : routine?.state === 'paused' ? 'platform_fault_paused'
        : undefined;
    if (!kind) return;
    const noticed = run.noticeDeliveryStatus === 'delivered' || run.noticeDeliveryStatus === 'unknown';
    const incident = await store.recordOperatorIncident({
      kind,
      routineId: run.routineId,
      occurrenceId: run.id,
      failedStage: stage,
      resultStatus: failure,
      deliveryStatus: run.deliveryStatus,
      confirmedWrites: effects?.confirmedWrites ?? 0,
      uncertainWrites: effects?.uncertainWrites ?? 0,
      effectCategories: effects?.categories ?? [],
      scheduleState: routine?.state ?? 'deleted',
      nextRecoveryStep: kind === 'uncertain_external_effect' ? 'customer_checks_external_change'
        : kind === 'platform_fault_paused' ? 'review_then_resume'
        : !noticed ? 'notice_not_sent'
        : routine?.state === 'active' ? 'next_run_scheduled' : 'none',
      at,
    });
    emitRoutineOperatorIncidentTelemetry(incident);
  } catch {
    // Operator incidents are observational: the occurrence has already settled.
  }
}

/**
 * The failed occurrence's one notice, in its own destination. The paused
 * routine's recovery notice posts only when that notice did not reach it:
 * a delivered or possibly delivered notice settles it, so the run never
 * posts twice.
 */
export async function deliverOneNotice(
  input: {
    store: RoutineStore;
    runId: string;
    access: RoutineRuntimeAccess;
    workLifecycle?: ShadowWorkLifecycle;
    threadRecord: RoutineThreadRecord;
  },
  publicError: string,
): Promise<void> {
  await deliverFailureNoticeBestEffort(input, publicError);
  try {
    const run = await input.store.getRun(input.runId);
    const recovery = run ? await input.store.getRecoveryDelivery(run.id) : undefined;
    if (!run || !recovery || recovery.status !== 'pending' || recovery.claimedAt !== null) return;
    if (run.noticeDeliveryStatus === 'delivered' || run.noticeDeliveryStatus === 'unknown') {
      if (await input.store.claimRecoveryDelivery({ occurrenceId: run.id, at: Date.now() }) !== 'claimed') return;
      await input.store.recordRecoveryDelivery({
        occurrenceId: run.id,
        at: Date.now(),
        ...(run.noticeDeliveryStatus === 'delivered' && run.noticeDeliveryMessageTs
          ? { outcome: 'accepted' as const, messageTs: run.noticeDeliveryMessageTs }
          : { outcome: 'unknown' as const }),
      });
      return;
    }
    const routine = await input.store.getRoutine(run.routineId);
    if (!routine) return;
    await deliverRoutineRecoveryNotice({ store: input.store, run, routine, access: input.access }, input.access.client);
  } catch {
    // The durable root-notice claim prevents a duplicate if this outward result is ambiguous.
  }
}

async function deliverFailureNoticeBestEffort(
  input: {
    store: RoutineStore;
    runId: string;
    access: RoutineRuntimeAccess;
    workLifecycle?: ShadowWorkLifecycle;
    threadRecord: RoutineThreadRecord;
  },
  publicError: string,
): Promise<void> {
  try {
    const run = await input.store.getRun(input.runId);
    // A destination that just refused the result cannot take its notice either:
    // a private thread's owner hears through the recovery notice instead.
    if (!run || run.status !== 'failed' || run.failureClass === 'channel_destination_unavailable' ||
        run.failureClass === 'direct_thread_unavailable') return;
    const routine = await input.store.getRoutine(run.routineId);
    if (!routine) return;
    const notice = {
      store: input.store,
      run,
      routine,
      access: input.access,
      ...(input.workLifecycle ? { workLifecycle: input.workLifecycle } : {}),
      threadRecord: input.threadRecord,
    };
    await (run.failureClass === 'spend_limited'
      ? (await import('./pause-notice.ts')).deliverRoutinePauseNotice(notice)
      : deliverRoutineFailureNotice({ ...notice, publicError }, input.access.client));
  } catch (error) {
    if (error instanceof RoutineRuntimeError &&
        error.failureClass === 'direct_thread_unavailable') {
      await (async () => {
        const run = await input.store.getRun(input.runId);
        if (!run) return;
        const routine = await input.store.getRoutine(run.routineId);
        if (!routine) return;
        await deliverRoutineRecoveryNotice({
          store: input.store,
          run,
          routine,
          access: input.access,
        }, input.access.client);
      })().catch(() => undefined);
    }
    // The failed occurrence remains available through its authorized management surface.
  }
}

/** One body-free recovery step: ids, a stage, a reason code and an outcome. */
function emitRoutineRecoveryTelemetry(
  event: Omit<RoutineRecoveryEvent, 'id'>,
  sink: Pick<Console, 'info'> = console,
): void {
  try {
    sink.info({
      component: 'routines',
      event: 'routine.recovery',
      routineId: event.routineId,
      occurrenceId: event.occurrenceId,
      stage: event.stage,
      reason: event.reason,
      outcome: event.outcome,
    });
  } catch {
    // Observability is best effort and must never change scheduling behavior.
  }
}

/**
 * One body-free operator incident, logged as an error so a Workers deployment's
 * error view shows it even where no operator webhook drains the store.
 */
function emitRoutineOperatorIncidentTelemetry(
  incident: RoutineOperatorIncident,
  sink: Pick<Console, 'error'> = console,
): void {
  try {
    sink.error({
      component: 'routines',
      event: 'routine.operator_incident',
      incidentKey: incident.incidentKey,
      kind: incident.kind,
      routineId: incident.routineId,
      occurrenceId: incident.occurrenceId,
      failedStage: incident.failedStage,
      resultStatus: incident.resultStatus,
      deliveryStatus: incident.deliveryStatus,
      confirmedWrites: incident.confirmedWrites,
      uncertainWrites: incident.uncertainWrites,
      effectCategories: incident.effectCategories,
      scheduleState: incident.scheduleState,
      nextRecoveryStep: incident.nextRecoveryStep,
      attemptCount: incident.attemptCount,
      revision: incident.revision,
    });
  } catch {
    // Observability is best effort and must never change scheduling behavior.
  }
}

