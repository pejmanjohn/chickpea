/**
 * How a scheduled run recovers once its agent has replied, or could not be
 * reached: the one heartbeat that reads it, delivery of its saved result with
 * a read back of a post whose outcome is unknown, the check that gates the
 * post, the occurrence's one notice, and content-free recovery events and
 * operator incidents. Loaded on first use (routines/execution.ts).
 */
import { isStateStoreDisconnect } from '../config/cf-state-proxies.ts';
import { installationRefusesWork } from '../config/installation-admission.ts';
import { getSlackStateStore, type PlatformEnv } from '../config/state-backend.ts';
import { withCreditedBack } from '../usage/run-settlement.ts';
import { isCredentialKeyringUnavailable } from '../slack/credential-keyring.ts';
import { isRetryableDependencyFailure } from '../slack/transport/types.ts';
import type { SlackStateStore } from '../slack/claim-store.ts';
import type { ShadowWorkLifecycle } from '../work/lifecycle.ts';
import { parseRoutineExecutionInitialData } from '../agents/routine-execution-data.ts';
import { readBackOwnPost, RoutineDeliverySupersededError, type RoutineFoundPost } from './day-post.ts';
import {
  deliverRoutineFailureNotice,
  deliverRoutineRecoveryNotice,
  deliverRoutineResult,
  recordRoutinePost,
  routeRoutineThread,
  routineDeliveryFailure,
  routineReadBackPost,
  RoutineDeliveryBusyError,
  RoutineDeliveryDeferredError,
  routineSlackClient,
  type RoutineThreadRecord,
} from './delivery.ts';
import { postDeliveryTaskFee, type PreparedExecution } from './execution.ts';
import { ROUTINE_LIMITS } from './limits.ts';
import { emitRoutineOperatorIncidentTelemetry } from './operator-incidents.ts';
import type {
  RoutineOperatorIncidentKind,
  RoutineRecoveryEvent,
  RoutineRecoveryOutcome,
  RoutineRecoveryStage,
  RoutineSideEffectSummary,
} from './recovery-types.ts';
import { assertRoutineReattachmentAttribution } from './reattachment.ts';
import {
  deliveryRecoveryDeadlineAt,
  recoveryNoticeAction,
  ROUTINE_CUSTOMER_BLOCKERS,
  settleRecoveryNoticeByRunNotice,
} from './recovery-window.ts';
import { RoutineRuntimeError, type RoutineRuntimeAccess } from './runtime.ts';
import { routineOccurrenceRunKey } from './schedule-signal.ts';
import type { RoutineSideEffectTracker } from './side-effects.ts';
import type {
  RoutineAgentSettlementV1,
  RoutineDefinition,
  RoutineFailureClass,
  RoutineRun,
  RoutineStore,
} from './types.ts';

export { deliveryRecoveryDeadlineAt };

export type IncidentStage = 'admission' | 'execution' | 'authorization' | 'delivery' | 'readback';

type SavedResultDelivery =
  | { kind: 'resumable' }
  | { kind: 'delivered' | 'unchanged'; recovered: boolean }
  | {
      kind: 'failed';
      failure: RoutineRuntimeError;
      stage: IncidentStage;
      recovered: boolean;
      /** Live access as the pre-delivery check saw it, when it resolved: the notice speaks with it. */
      access?: RoutineRuntimeAccess;
    };

const ACCESS_CHANGED = 'Channel access changed while the routine was running.';

/** Live access could not be checked before the run's recovery window ended: Chickpea's miss, not its task's. */
export function accessUnverifiedFailure(): RoutineRuntimeError {
  return new RoutineRuntimeError(
    'slack_rate_limited',
    'Chickpea could not verify access to post this run before its recovery window ended.',
  );
}

/**
 * Deliver a saved result, once, inside its recovery window. A post whose
 * outcome went unknown is read back first: found, it is reconciled; proven
 * absent, it is posted again (at most ROUTINE_LIMITS.maxDeliveryAttempts
 * claims); otherwise the run waits, and never posts blind. Live access, the
 * run's attribution and its memory lease are checked just before posting,
 * and the post speaks as that live access: an outage waits, a revocation
 * withholds the result.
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
  // An answer that did not come waits while the window is open; past it, the run fails without blaming its task.
  const unverified = async (
    authorization: Extract<DeliveryAuthorization, { kind: 'transient' }>,
  ): Promise<SavedResultDelivery> => {
    if (open()) {
      await recordRecovery(store, run, authorization.stage, authorization.reason, 'deferred', clock());
      return { kind: 'resumable' };
    }
    return { kind: 'failed', stage: 'authorization', recovered, failure: accessUnverifiedFailure() };
  };
  const revoked = (authorization: Extract<DeliveryAuthorization, { kind: 'revoked' }>): SavedResultDelivery => ({
    kind: 'failed', stage: 'authorization', recovered, failure: authorization.failure,
    ...(authorization.access ? { access: authorization.access } : {}),
  });
  if (run.deliveryStatus === 'delivered') return { kind: 'delivered', recovered };
  if (run.deliveryStatus === 'leased') {
    // A concurrent post may still be in flight. Keep its lease intact.
    if ((run.deliveryLeaseUntil ?? Infinity) > clock()) return { kind: 'resumable' };
    run = prepared.run = await store.recordDelivery({
      occurrenceId: run.id, outcome: 'unknown', at: clock(), failureClass: 'delivery_unknown',
    });
  }
  if (run.deliveryStatus === 'unknown') {
    // Of a run with several posts, only the one after those already in Slack can be in doubt.
    const post = run.deliveryPosts?.posted.length ?? 0;
    const found = await readBackOwnPost(resultDeliveryInput(prepared, settlement, prepared.access, submissionId), routineSlackClient(prepared.access))
      .catch(() => 'unavailable' as const);
    if (typeof found === 'object') {
      const threadTs = found.dayThreadTs ?? prepared.routine.destination.threadTs;
      // The post is in Slack: its receipt is kept whatever live access says now.
      run = prepared.run = await store.reconcileDelivery({
        occurrenceId: run.id, at: clock(), outcome: 'delivered', channelId: prepared.routine.channelId, messageTs: found.messageTs,
        ...(threadTs ? { threadTs } : {}),
      });
      await reconcileRoutineResult(prepared, settlement, submissionId, found, post);
      await recordRecovery(store, run, 'readback', 'ack_lost', 'reconciled', clock());
      if (run.deliveryStatus === 'delivered') return { kind: 'delivered', recovered: true };
      // An overlapping attempt settled this post first and holds, or lost, the claim for the rest: it settles the run.
      if (run.deliveryStatus !== 'none') return { kind: 'resumable' };
      // Posts after it are still to come: the run claims again and posts them.
      recovered = true;
    } else if (found === 'absent' && (run.deliveryAttempts ?? 0) < ROUTINE_LIMITS.maxDeliveryAttempts && open()) {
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
    return { kind: 'failed', stage: 'delivery', recovered, failure: recordedDeliveryFailure(run.failureClass) };
  }
  const authorization = await authorizeDelivery(prepared);
  if (authorization.kind === 'transient') return unverified(authorization);
  if (authorization.kind === 'revoked') return revoked(authorization);
  // The post speaks as the access just checked. If that bot is no longer
  // there, it respeaks once, only as access that passes the same check.
  let speaking = authorization.access;
  let respoken: DeliveryAuthorization | undefined;
  const respeak = async () => {
    respoken = await authorizeDelivery(prepared);
    if (respoken.kind === 'authorized') return speaking = respoken.access;
    throw respoken.kind === 'revoked' ? respoken.failure : new RoutineDeliveryDeferredError('speaker_unverified');
  };
  let failure: RoutineRuntimeError | undefined;
  let failedStage: IncidentStage = 'delivery';
  let unchanged = false;
  try {
    unchanged = await deliverRoutineResult({
      ...resultDeliveryInput(prepared, settlement, speaking, submissionId, respeak),
      // A retry after an unknown post leaves the Work ledger's own record of that post as it is.
      ...(prepared.workLifecycle && !retriedFromUnknown ? { workLifecycle: prepared.workLifecycle } : {}),
      retryRateLimited: open() && (run.deliveryAttempts ?? 0) + 1 < ROUTINE_LIMITS.maxDeliveryAttempts,
    }, speaking.client) === undefined;
  } catch (error) {
    const refusal = respoken as DeliveryAuthorization | undefined;
    if (refusal?.kind === 'revoked' && error === refusal.failure) return revoked(refusal);
    if (refusal?.kind === 'transient' && error instanceof RoutineDeliveryDeferredError) return unverified(refusal);
    // An overlapping attempt holds or finished this run's delivery: it settles the run.
    if (error instanceof RoutineDeliverySupersededError) return { kind: 'resumable' };
    // Another run of the report date is posting: post after it.
    if (error instanceof RoutineDeliveryBusyError) {
      if (open()) return { kind: 'resumable' };
      failure = new RoutineRuntimeError('internal_error', 'Another run of this schedule was still posting when its delivery window ended.');
    } else if (error instanceof RoutineDeliveryDeferredError) {
      // Nothing was posted and the claim was released: post again while the window is open.
      if (open()) {
        await recordRecovery(store, run, 'delivery', error.reason, 'deferred', clock());
        return { kind: 'resumable' };
      }
      if (error.reason === 'speaker_unverified') {
        failure = accessUnverifiedFailure();
        failedStage = 'authorization';
      } else {
        failure = error.reason === 'slack_rate_limited'
          ? routineDeliveryFailure('slack_rate_limited')
          : new RoutineRuntimeError('internal_error', 'Slack did not take the scheduled post within its delivery window.');
      }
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
  return {
    kind: 'failed', stage: failedStage, recovered, access: speaking,
    failure: failure ?? recordedDeliveryFailure(run.failureClass),
  };
}

function recordedDeliveryFailure(prior: RoutineRun['failureClass']): RoutineRuntimeError {
  return routineDeliveryFailure(
    prior === 'direct_thread_unavailable' || prior === 'channel_destination_unavailable' ||
    prior === 'slack_rate_limited' || prior === 'result_invalid' ? prior : 'delivery_unknown',
  );
}

function resultDeliveryInput(
  prepared: PreparedExecution,
  settlement: Extract<RoutineAgentSettlementV1, { outcome: 'completed' }>,
  access: RoutineRuntimeAccess,
  submissionId: string | undefined,
  respeak?: () => Promise<RoutineRuntimeAccess>,
) {
  return {
    store: prepared.store, run: prepared.run, routine: prepared.routine,
    access, message: settlement.result.message,
    ...(settlement.result.moreMessages?.length ? { moreMessages: settlement.result.moreMessages } : {}),
    changeKeyHash: settlement.result.changeKeyHash,
    ...(settlement.result.artifacts ? { artifacts: settlement.result.artifacts } : {}),
    ...settledComponents(settlement.result, () => getSlackStateStore(prepared.env)),
    threadRecord: prepared.threadRecord,
    ...(respeak ? { respeak } : {}),
    beforePost: () => postDeliveryTaskFee(prepared, submissionId),
    readBack: prepared.dayPost,
    now: prepared.clock,
    ...(prepared.sleep ? { sleep: prepared.sleep } : {}),
  };
}

/**
 * The settled result's components as delivery takes them. A settlement is
 * stored data, so moreComponents is read with a check: anything but a list
 * leaves the later posts their text.
 */
function settledComponents(
  result: Extract<RoutineAgentSettlementV1, { outcome: 'completed' }>['result'],
  state: () => SlackStateStore,
): Pick<Parameters<typeof deliverRoutineResult>[0], 'components'> {
  const more = Array.isArray(result.moreComponents) ? result.moreComponents : undefined;
  if (!result.components && !more) return {};
  return {
    components: {
      ...(result.components ? { value: result.components } : {}),
      ...(more ? { more } : {}),
      state,
    },
  };
}

/**
 * Settle a result the run's read back found in Slack after its acknowledgement
 * was lost, as its post would have: its thread record, under the thread it
 * actually replied in, and, only if live access still allows the run to
 * deliver, its thread route and its components' surfaces. Best effort; the
 * post stands either way.
 */
async function reconcileRoutineResult(
  prepared: PreparedExecution,
  settlement: Extract<RoutineAgentSettlementV1, { outcome: 'completed' }>,
  submissionId: string | undefined,
  found: RoutineFoundPost,
  /** Which of the run's posts it is, from 0. */
  index: number,
): Promise<void> {
  try {
    const input = resultDeliveryInput(prepared, settlement, prepared.access, submissionId);
    const { afterDelivered, ...recorded } = await routineReadBackPost(input, index);
    const threadTs = found.dayThreadTs ?? input.routine.destination.threadTs;
    await recordRoutinePost(input.threadRecord, {
      workspaceId: input.routine.workspaceId,
      destination: { threadTs },
    }, input.access.config.agentId, {
      channelId: input.routine.channelId,
      messageTs: found.messageTs,
      ...recorded,
    });
    // Its thread routes and its buttons post as live access allows now, never as the run's first access.
    const authorization = await authorizeDelivery(prepared);
    if (authorization.kind !== 'authorized') return;
    await routeRoutineThread(input.threadRecord, input.routine, authorization.access.config.agent, { messageTs: found.messageTs, threadTs });
    await afterDelivered?.({
      messageTs: found.messageTs,
      client: routineSlackClient(authorization.access),
      access: authorization.access,
      textOnly: false,
      ...(found.dayThreadTs ? { dayThreadTs: found.dayThreadTs } : {}),
    });
  } catch {
    console.warn('[chickpea] a scheduled post read back was not recorded in its thread');
  }
}

type DeliveryAuthorization =
  | { kind: 'authorized'; access: RoutineRuntimeAccess }
  | { kind: 'transient'; stage: 'access' | 'memory_lease'; reason: string }
  | { kind: 'revoked'; failure: RoutineRuntimeError; access?: RoutineRuntimeAccess };

/**
 * Whether the saved result may still be posted: the run's memory was not
 * quarantined, live access as Slack and the store say now, the run's admitted
 * attribution, privacy fence and connection grants, and the memory delivery
 * lease for the bot that speaks now. Reads no Slack history. An answer that
 * did not come is transient; a definite one that differs withholds the result.
 */
async function authorizeDelivery(prepared: PreparedExecution): Promise<DeliveryAuthorization> {
  // Dispatched with its memory quarantined: no observer, first or reattached, may deliver it.
  if (parseRoutineExecutionInitialData(prepared.envelope.initialData).runtimePlan.memoryEpoch === Number.MAX_SAFE_INTEGER) {
    return { kind: 'revoked', failure: new RoutineRuntimeError('access_denied', ACCESS_CHANGED) };
  }
  let access: RoutineRuntimeAccess;
  try {
    access = await prepared.resolveAccess();
  } catch (error) {
    if (isTransientVerification(error)) return { kind: 'transient', stage: 'access', reason: transientReason(error) };
    return {
      kind: 'revoked',
      failure: error instanceof RoutineRuntimeError
        ? error
        : new RoutineRuntimeError('internal_error', 'Chickpea could not verify access to post this run.'),
    };
  }
  try {
    assertRoutineReattachmentAttribution(prepared.run, prepared.envelope, access);
  } catch (error) {
    return {
      kind: 'revoked', access,
      failure: error instanceof RoutineRuntimeError ? error : new RoutineRuntimeError('access_denied', ACCESS_CHANGED),
    };
  }
  try {
    // The prompt's lease answers for the bot it was taken for; any other speaker is checked afresh.
    const sameSpeaker = prepared.prompt !== undefined &&
      access.botUserId === prepared.access.botUserId && access.client === prepared.access.client;
    const validate = sameSpeaker ? prepared.prompt!.validateMemoryLease : await prepared.prepareMemoryLease(access);
    if (!(await validate())) {
      return { kind: 'revoked', access, failure: new RoutineRuntimeError('access_denied', ACCESS_CHANGED) };
    }
  } catch (error) {
    if (isTransientVerification(error)) return { kind: 'transient', stage: 'memory_lease', reason: transientReason(error) };
    return { kind: 'revoked', access, failure: new RoutineRuntimeError('access_denied', ACCESS_CHANGED) };
  }
  return { kind: 'authorized', access };
}

/**
 * The access the notice of a result withheld at its pre-delivery check speaks
 * with: live access, never the access the run began with. None, so nothing
 * reaches Slack, while the installation is refused or its Slack connection is
 * gone, or once the destination became more visible than the run was
 * admitted for (a private Channel made public, an unshared one shared, a DM
 * its owner can no longer use), where even the schedule's name would leak.
 */
export async function authorizationNoticeAccess(
  prepared: PreparedExecution,
  checked: RoutineRuntimeAccess | undefined,
): Promise<RoutineRuntimeAccess | undefined> {
  if (await installationRefusesWork(prepared.env).catch(() => true)) return undefined;
  const access = checked ?? await prepared.resolveAccess().catch(() => undefined);
  if (!access) return undefined;
  const admitted = prepared.access;
  const widened = (admitted.channelShared !== true && access.channelShared === true) ||
    (admitted.channelPrivate === true && access.channelPrivate === false);
  return widened ? undefined : access;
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

  /**
   * Renew the lease while the agent is read, which may take minutes. It renews
   * at once first: a reattaching observer claimed before it prepared.
   */
  renewWhile(): void {
    if (!this.claimed || this.timer) return;
    const renew = () => {
      const at = this.now();
      void this.store.renewRunningObservation({
        occurrenceId: this.occurrenceId, owner: this.owner, at, leaseUntil: at + ROUTINE_LIMITS.observationLeaseMs,
      }).catch(() => undefined);
    };
    renew();
    this.timer = setInterval(renew, ROUTINE_LIMITS.observationRenewMs);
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

/** A recovery step's reason is an enum code, never text: checked before it is logged or kept. */
const RECOVERY_CODE = /^[a-z][a-z0-9_]{0,63}$/;

export async function recordRecovery(
  store: RoutineStore,
  run: Pick<RoutineRun, 'id' | 'routineId'>,
  stage: RoutineRecoveryStage,
  reason: string,
  outcome: RoutineRecoveryOutcome,
  at: number,
): Promise<void> {
  if (!RECOVERY_CODE.test(reason)) return;
  const event = { occurrenceId: run.id, routineId: run.routineId, stage, reason, outcome, at };
  const recorded = await store.recordRecoveryEvent(event).catch(() => undefined);
  emitRoutineRecoveryTelemetry({ ...event, createdAt: at });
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
    if (!run || run.status !== 'failed' || !failure || ROUTINE_CUSTOMER_BLOCKERS.has(failure)) return;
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

interface NoticeInput {
  store: RoutineStore;
  runId: string;
  access: RoutineRuntimeAccess;
  workLifecycle?: ShadowWorkLifecycle;
  threadRecord: RoutineThreadRecord;
  now?: () => number;
}

/**
 * The notice for a run that failed while preparing or reattaching. A
 * reattached run has no dispatch-time visibility snapshot, so on `access_denied`
 * in a Channel that is shared or public, fail closed and post nothing rather
 * than leaking the schedule's name into a widened destination.
 */
export async function deliverPrepareFailureNotice(input: {
  env: PlatformEnv;
  store: RoutineStore;
  run: RoutineRun;
  routine: RoutineDefinition;
  resolveAccess: (terminal: RoutineRun) => Promise<RoutineRuntimeAccess>;
  threadRecord: RoutineThreadRecord;
  publicError: string;
  creditedBack: boolean;
  now: () => number;
}): Promise<void> {
  if (await installationRefusesWork(input.env).catch(() => true)) return;
  const terminalRun = await input.store.getRun(input.run.id);
  if (!terminalRun) return;
  const freshAccess = await input.resolveAccess(terminalRun).catch(() => undefined);
  if (!freshAccess) return;
  if (
    input.run.flueAgentEnvelope &&
    terminalRun.failureClass === 'access_denied' &&
    input.routine.destination.kind === 'channel' &&
    (freshAccess.channelShared === true || freshAccess.channelPrivate === false)
  ) {
    return;
  }
  await deliverOneNotice({
    store: input.store,
    runId: input.run.id,
    access: freshAccess,
    threadRecord: input.threadRecord,
    now: input.now,
  }, withCreditedBack(terminalRun.publicError ?? input.publicError, input.creditedBack));
}

/**
 * The failed occurrence's one notice, in its own destination. The paused
 * routine's recovery notice posts only when that notice did not reach it, as
 * recoveryNoticeAction decides for this observer and the heartbeat's sweep
 * alike: a delivered or possibly delivered notice settles it, and one that
 * may still post leaves it to the sweep, so the run never posts twice.
 */
export async function deliverOneNotice(input: NoticeInput, publicError: string): Promise<void> {
  const now = input.now ?? Date.now;
  await deliverFailureNoticeBestEffort(input, publicError);
  try {
    const run = await input.store.getRun(input.runId);
    const recovery = run ? await input.store.getRecoveryDelivery(run.id) : undefined;
    if (!run || !recovery || recovery.status !== 'pending' || recovery.claimedAt !== null) return;
    const action = recoveryNoticeAction(run, now());
    if (action === 'settle') {
      await settleRecoveryNoticeByRunNotice(input.store, run, now());
      return;
    }
    if (action === 'wait') return;
    const routine = await input.store.getRoutine(run.routineId);
    if (!routine) return;
    await deliverRoutineRecoveryNotice({ store: input.store, run, routine, access: input.access, now }, input.access.client);
  } catch {
    // The durable root-notice claim prevents a duplicate if this outward result is ambiguous.
  }
}

async function deliverFailureNoticeBestEffort(input: NoticeInput, publicError: string): Promise<void> {
  const now = input.now ?? Date.now;
  try {
    const run = await input.store.getRun(input.runId);
    // A destination that just refused the result cannot take its notice either:
    // a private thread's owner hears through the recovery notice instead.
    if (!run || run.status !== 'failed' || run.failureClass === 'channel_destination_unavailable' ||
        run.failureClass === 'direct_thread_unavailable') return;
    // If the pause sweep already claimed or posted a recovery notice while this
    // observer was stalled, post nothing so the occurrence never gets two warnings.
    const recovery = await input.store.getRecoveryDelivery(run.id);
    if (recovery && (recovery.status === 'accepted' || recovery.status === 'unknown' ||
        (recovery.status === 'pending' && recovery.claimedAt !== null))) return;
    const routine = await input.store.getRoutine(run.routineId);
    if (!routine) return;
    const notice = {
      store: input.store,
      run,
      routine,
      access: input.access,
      ...(input.workLifecycle ? { workLifecycle: input.workLifecycle } : {}),
      threadRecord: input.threadRecord,
      now,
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
          now,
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
