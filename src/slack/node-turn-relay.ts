import { workspaceTurnRecovery } from './workspace-turn-host.ts';
import { TurnFailureLog } from './turn-failure.ts';
import { attemptFailureFacts, errorFacts, errorKind } from '../observability/error-facts.ts';
import type { WebClient } from '@slack/web-api';

import {
  getSlackStateStore,
  getBoardStore,
  getConfigStore,
  getIdentityStore,
  getManagementStore,
  onNodeBoardWrite,
  getRoutineStore,
  getSettingsStore,
  getWebChatStore,
  getWorkStore,
  isCloudflareTarget,
  type PlatformEnv,
} from '../config/state-backend.ts';
import {
  completeAgentWelcomeDelivery,
  completeSettledAgentWelcomeHandoff,
  deliverManagementReceiptToSlack,
  drainManagementReceiptOutbox,
  failAgentWelcomeTurn,
  isAgentCreatedWelcome,
  type SetupWakeRequest,
} from '../management/receipts.ts';
import type { SlackStateStore } from './claim-store.ts';
import type { WorkStore } from '../work/types.ts';
import { DurableRunDriver } from '../work/driver.ts';
import {
  createLedgerSlackRunHandler,
  type LedgerSlackTurnExecutor,
} from './ledger-turn-driver.ts';
import {
  getClient,
  repairSlackInteractionProgress,
  runTurn,
  type SlackStopEnding,
} from './run-turn.ts';
import {
  flueTurnDriver,
  AgentPromptFailure,
  WebTurnUnstaged,
  type SlackThreadAgentTarget,
} from './flue-dispatch.ts';
import {
  recoveryFailureTextIn,
  type SlackStopNoteFacts,
} from './web-client-presenter.ts';
import { slackAgentThreadKey } from './thread-key.ts';
import { receiveAlarmExecutorStop, StopAbortFence } from './runner-stops.ts';
import {
  removeEndedReceipts,
  stopNoteFacts,
  stopRefusedDispatch,
  tellStopperAlreadyFinished,
} from './turn-executor.ts';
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
import { withAgentAppExecution } from './agent-apps/index.ts';
import { recordSlackInstallationUnavailable } from './installation-observability.ts';
import {
  isTurnJobStopRefusal,
  MAX_POST_DISPATCH_ATTEMPTS,
  TURN_STOP_HOLD_RETRY_MS,
  turnJobGate,
} from './turn-jobs.ts';
import {
  closedInteractionCleanup,
  isWebTurnRefusal,
  logWebTurnNotRunnable,
  logWebTurnRefused,
  webTurnSupport,
  webWaitOpen,
  WEB_CONVERSATION_SUPPORT_RETRY_MS,
} from './web-conversation-support.ts';
import { slackPresentationStatePort } from './presentation-state-port.ts';
import { recordDeliveredSlackAgentMessage } from './public-context.ts';
import { createAgentAskCollector, type SlackAgentAskRequest } from './agent-asks.ts';
import type { SlackFrontDeskHandoffRequest } from './front-desk.ts';
import {
  abandonTerminalSlackPresentationBestEffort,
  postRecoveryNoticeBestEffort,
  drainSlackPresentationRepairs,
  slackPresentationRepairFailureCode,
} from './presentation-repair.ts';
import type { ProductTelemetryCapture } from '../telemetry/client.ts';
import { createPlatformProductTelemetry } from '../telemetry/platform.ts';

const NODE_RECONCILE_INTERVAL_MS = 30_000;
const NODE_RETRY_BACKOFF_MS = 2_000;

type NodePendingTurn = Awaited<
  ReturnType<NonNullable<SlackStateStore['listPendingTurns']>>
>[number];

let started = false;
// One ordered loop per Slack Agent thread (`slackAgentThreadKey`). A slow turn
// holds only its own thread; unrelated threads start their own loops.
const threadLoops = new Map<string, Promise<void>>();
// Threads whose active loop must list pending turns again before it exits.
const threadRelistRequested = new Set<string>();
// Ledger runs, cleanups, repairs, and receipts run in one single-flight
// wake-level pass that never waits on thread loops.
let wakePass: Promise<void> | undefined;
let wakePassRequested = false;
// The stop outbox runs in its own single-flight pass, beside the thread loops
// and the wake-level pass, so a stop never waits on the run it stops.
let stopPass: Promise<void> | undefined;
let stopPassRequested = false;
// Stop aborts in flight, per thread: a thread loop starts no turn while one
// is out, since the abort stops whatever the thread's instance runs then.
const stopAborts = new StopAbortFence();
let retryTimer: ReturnType<typeof setTimeout> | undefined;
let reconcileTimer: ReturnType<typeof setInterval> | undefined;
// A test's stand-ins for the wakes that name none: admission's own, a stop's, and the retry timer's.
let wakeDefaults: Omit<NodeTurnRelayDrainOptions, 'env'> | undefined;

/** Focused seam for running admitted turns end to end in one process. */
export function setNodeTurnRelayWakeDefaults(defaults: Omit<NodeTurnRelayDrainOptions, 'env'> | undefined): void {
  wakeDefaults = defaults;
}
/**
 * Admits the asks a delivered Agent reply made. The Slack channel module
 * registers it at startup: it imports this relay, so the relay cannot import
 * it back.
 */
let agentAskDispatcher: ((request: SlackAgentAskRequest, env?: PlatformEnv) => Promise<void>) | undefined;

export function registerNodeAgentAskDispatcher(
  dispatcher: (request: SlackAgentAskRequest, env?: PlatformEnv) => Promise<void>,
): void {
  agentAskDispatcher = dispatcher;
}
/** Admits the takeover a delivered front-desk hand-off asked for; registered like the ask dispatcher. */
let frontDeskDispatcher: ((request: SlackFrontDeskHandoffRequest, env?: PlatformEnv) => Promise<void>) | undefined;

export function registerNodeFrontDeskDispatcher(
  dispatcher: (request: SlackFrontDeskHandoffRequest, env?: PlatformEnv) => Promise<void>,
): void {
  frontDeskDispatcher = dispatcher;
}

/** Admits a finished setup's wake; registered by the Slack channel module, as asks are. */
let setupWakeAdmitter: ((request: SetupWakeRequest, env?: PlatformEnv) => Promise<'queued' | 'refused'>) | undefined;

export function registerNodeSetupWakeAdmitter(
  admitter: (request: SetupWakeRequest, env?: PlatformEnv) => Promise<'queued' | 'refused'>,
): void {
  setupWakeAdmitter = admitter;
}
let shuttingDown = false;

export { slackPresentationStatePort } from './presentation-state-port.ts';

function scheduleNodeTurnRelayRetry(
  env: PlatformEnv | undefined,
  delayMs = NODE_RETRY_BACKOFF_MS,
): void {
  if (retryTimer || shuttingDown) return;
  retryTimer = setTimeout(() => {
    retryTimer = undefined;
    void wakeNodeTurnRelay(env);
  }, Math.max(NODE_RETRY_BACKOFF_MS, delayMs));
  retryTimer.unref();
}

/** A store failure must never reject a wake: every caller wakes the relay with
 * `void wakeNodeTurnRelay(...)`, so a rejection would take the Node process
 * down as an unhandled rejection. Log it and hand production drains to the
 * bounded retry timer; injected test/store drains stay caller-owned. */
function reportNodeTurnRelayFailure(
  error: unknown,
  options: NodeTurnRelayDrainOptions,
): void {
  console.error('[chickpea] node turn relay drain failed:', errorFacts(error));
  if (!options.state) scheduleNodeTurnRelayRetry(options.env);
}

/** Start the independent, unref'ed recovery heartbeat for compatibility jobs
 * and the channel-neutral ledger driver. Ledger execution remains default-off
 * until an exact workspace/channel canary assigns future admissions. */
export function startNodeTurnRelay(): void {
  if (started || isCloudflareTarget()) return;
  shuttingDown = false;
  started = true;
  // A Work Board write may arm a Slack post; the wake pass delivers it.
  onNodeBoardWrite(() => void wakeNodeTurnRelay());
  queueMicrotask(() => {
    void wakeNodeTurnRelay();
  });
  reconcileTimer = setInterval(() => {
    void wakeNodeTurnRelay();
  }, NODE_RECONCILE_INTERVAL_MS);
  reconcileTimer.unref();
}

/** Stop new wakes and wait for every thread loop and the wake-level pass
 * before ownership release. Loops finish the turns they already listed. */
export async function stopNodeTurnRelay(): Promise<void> {
  shuttingDown = true;
  started = false;
  onNodeBoardWrite(undefined);
  wakePassRequested = false;
  stopPassRequested = false;
  if (retryTimer) clearTimeout(retryTimer);
  retryTimer = undefined;
  if (reconcileTimer) clearInterval(reconcileTimer);
  reconcileTimer = undefined;
  await Promise.all([...threadLoops.values(), wakePass, stopPass]);
}

/**
 * Wake after admission (a created stop included), on the reconcile heartbeat,
 * and on bounded retry. Delivers the stop outbox, lists pending turns, starts
 * a loop for every thread that has none, and requests the wake-level pass.
 * The returned promise settles once the stop pass, the loops this wake
 * started (plus the pass each requests on exit) and the pass this wake
 * started or joined have finished. It never waits for a loop an earlier wake
 * started: that loop re-lists its thread before exiting, so a message
 * admitted mid-turn runs after it without holding other threads, and a stop
 * reaches the turn that loop is running. Never rejects.
 */
export async function wakeNodeTurnRelay(
  env?: PlatformEnv,
  overrides: Omit<NodeTurnRelayDrainOptions, 'env'> = {},
): Promise<void> {
  if (isCloudflareTarget()) return;
  if (shuttingDown) return;
  const options: NodeTurnRelayDrainOptions = { ...wakeDefaults, ...overrides, ...(env ? { env } : {}) };
  const stops = requestNodeStopPass(options);
  const loops = await startNodeThreadLoops(options);
  await Promise.all([stops, ...loops, requestNodeWakePass(options)]);
}

/** Single-flight stop outbox pass; a wake arriving mid-pass requests one more round. */
function requestNodeStopPass(options: NodeTurnRelayDrainOptions): Promise<void> {
  if (stopPass) {
    stopPassRequested = true;
    return stopPass;
  }
  if (shuttingDown) return Promise.resolve();
  stopPass = (async () => {
    try {
      do {
        stopPassRequested = false;
        await deliverNodeStopNotices(options);
      } while (stopPassRequested && !shuttingDown);
    } finally {
      stopPass = undefined;
    }
  })();
  return stopPass;
}

/**
 * The stop outbox on Node (KTD2, KTD16): no runner Durable Object owns the
 * run, so each due stop is taken here, in the process that runs it. The relay
 * runs a thread's turns in order, as the Cloudflare alarm executor does, so
 * the same rules decide it (receiveAlarmExecutorStop): while the stopped
 * row's Flue submission is unsettled, its coordinator instance is aborted
 * from the persisted dispatch envelope, and the turn's own observation reads
 * the `aborted` settlement and takes the stopped ending. A settled row is
 * acknowledged without an abort (R22); a dispatch whose receipt is not
 * recorded yet keeps the notice owed, so the abort repeats once the
 * submission exists. Each stop runs in the thread's abort fence, so the
 * thread's loop starts no later turn while its abort is out (at most
 * THREAD_RUNNER_STOP_ABORT_TIMEOUT_MS; a slower one is retried). Never
 * rejects.
 */
async function deliverNodeStopNotices(options: NodeTurnRelayDrainOptions): Promise<void> {
  try {
    const state = options.state ?? getSlackStateStore(options.env);
    if (!state.deliverStopNotices || !state.turnJobView) return;
    const turnJobView = state.turnJobView.bind(state);
    const abortAgent = options.abortAgent ?? flueTurnDriver.stop;
    const nextDueAt = await state.deliverStopNotices((notice) =>
      stopAborts.run(notice.runnerKey, async () => receiveAlarmExecutorStop(
        await turnJobView(notice.turnJobId),
        abortAgent,
        () => turnJobView(notice.turnJobId),
      )));
    // Production drains retry an owed notice; injected test drains stay caller-owned.
    if (nextDueAt !== undefined && !options.state) {
      scheduleNodeTurnRelayRetry(options.env, nextDueAt - Date.now());
    }
  } catch (error) {
    reportNodeTurnRelayFailure(error, options);
  }
}

async function startNodeThreadLoops(
  options: NodeTurnRelayDrainOptions,
): Promise<Promise<void>[]> {
  let drain: NodeThreadDrain;
  let pending: NodePendingTurn[];
  try {
    // Opening the stores can throw on a failed SQLite open; that must reach
    // the retry timer, not reject a `void`-called wake.
    const created = createNodeThreadDrain(options);
    if (!created) return [];
    drain = created;
    pending = await drain.listPendingTurns();
  } catch (error) {
    reportNodeTurnRelayFailure(error, options);
    return [];
  }
  // stopNodeTurnRelay awaits only loops that exist when it runs.
  if (shuttingDown) return [];
  const groups = new Map<string, NodePendingTurn[]>();
  for (const job of pending) {
    const key = slackAgentThreadKey(job.turn, job.assignment);
    const jobs = groups.get(key);
    if (jobs) jobs.push(job);
    else groups.set(key, [job]);
  }
  const startedLoops: Promise<void>[] = [];
  for (const [key, jobs] of groups) {
    if (threadLoops.has(key)) {
      threadRelistRequested.add(key);
      continue;
    }
    const loop = runNodeThreadLoop(key, jobs, drain, options);
    threadLoops.set(key, loop);
    // The combined drain ran cleanups and repairs right after its turns; keep
    // that promptness without making the thread wait for them.
    startedLoops.push(loop.then(() => requestNodeWakePass(options)));
  }
  return startedLoops;
}

/** Run one thread's turns in admission order. A thread never has two loops,
 * and the loop re-lists its thread before exiting so a message admitted
 * during the last turn is not stranded until the reconcile heartbeat. */
async function runNodeThreadLoop(
  key: string,
  initialJobs: NodePendingTurn[],
  initialDrain: NodeThreadDrain,
  options: NodeTurnRelayDrainOptions,
): Promise<void> {
  // A turn that stays pending after running (a deferred terminal) is left to
  // the next wake rather than rerun by this loop.
  const attempted = new Set<string>();
  let drain = initialDrain;
  let jobs = initialJobs;
  try {
    for (;;) {
      for (const job of jobs) {
        attempted.add(job.id);
        // Never while a stop's abort for an earlier turn of the thread is out.
        await stopAborts.clear(key);
        // A retained turn holds its thread until a later wake redrives it.
        if (!(await drain.runJob(job))) return;
      }
      if (shuttingDown) return;
      threadRelistRequested.delete(key);
      // A fresh context per cycle, as each combined drain had: installation
      // resolutions are cached for the life of one context.
      const next = createNodeThreadDrain(options);
      if (!next) return;
      drain = next;
      jobs = (await drain.listPendingTurns()).filter((job) =>
        !attempted.has(job.id) && slackAgentThreadKey(job.turn, job.assignment) === key
      );
      if (shuttingDown) return;
      if (jobs.length === 0 && !threadRelistRequested.has(key)) return;
    }
  } catch (error) {
    reportNodeTurnRelayFailure(error, options);
  } finally {
    // Runs in the same tick as the exit decision, so a wake either sees this
    // loop (and requests a re-list) or sees none and starts a new one.
    threadLoops.delete(key);
    threadRelistRequested.delete(key);
  }
}

/** Single-flight wake-level pass; a wake arriving mid-pass joins it and
 * requests one more round, as the combined drain did. */
function requestNodeWakePass(options: NodeTurnRelayDrainOptions): Promise<void> {
  if (wakePass) {
    wakePassRequested = true;
    return wakePass;
  }
  if (shuttingDown) return Promise.resolve();
  wakePass = (async () => {
    try {
      do {
        wakePassRequested = false;
        try {
          await drainNodeWakePassOnce(options);
        } catch (error) {
          // Leave rather than spin on the same failure.
          reportNodeTurnRelayFailure(error, options);
          wakePassRequested = false;
          return;
        }
      } while (wakePassRequested && !shuttingDown);
    } finally {
      // Cleared in the same tick as the exit check, so no edge wake is lost.
      wakePass = undefined;
    }
  })();
  return wakePass;
}

interface NodeTurnRelayDrainOptions {
  env?: PlatformEnv;
  /** Test seam for proving the real Node relay wiring without global stores. */
  state?: SlackStateStore;
  work?: WorkStore;
  client?: WebClient;
  /** Focused seam for proving identity isolation and rotation. */
  resolveInstallation?: SlackInstallationContextResolver;
  verifyInstallationAccess?: SlackInstallationAccessVerifier;
  executeTurn?: LedgerSlackTurnExecutor;
  productTelemetry?: ProductTelemetryCapture;
  /** Focused seam: the in-process Flue abort of a stopped run. */
  abortAgent?: (target: SlackThreadAgentTarget) => Promise<void>;
  /** A level only a test names. */
  webConversationLevel?: number;
}

function createNodeTurnRelayContext(options: NodeTurnRelayDrainOptions) {
  const env = options.env;
  const state = options.state ?? getSlackStateStore(env);
  const config = getConfigStore(env);
  const executeTurn = options.executeTurn ?? runTurn;
  const productTelemetry = options.productTelemetry ?? (!options.state
    ? createPlatformProductTelemetry({
        ...(env ? { env } : {}),
        settings: getSettingsStore(env),
        config,
      })
    : undefined);
  const shouldResolveIdentity = Boolean(options.resolveInstallation) ||
    (!options.client && !options.executeTurn);
  // A run whose stored speaker is its Agent app's own bot posts and edits as that bot.
  const resolveInstallation = options.resolveInstallation ??
    withAgentAppExecution((workspaceId: string) => resolveSlackInstallationExecutionContext(workspaceId, env), env);
  const verifyInstallationAccess = options.verifyInstallationAccess ?? verifySlackInstallationTurnAccess;
  const installationFor = withWebConversationBinding(
    cacheSlackInstallationExecutionContexts(resolveInstallation),
    () => getWebChatStore(env),
    () => ({
      identity: getIdentityStore(env), config: getConfigStore(env), agentApps: { env, settings: getSettingsStore(env) },
    }),
  );
  return {
    env,
    state,
    config,
    executeTurn,
    productTelemetry,
    shouldResolveIdentity,
    verifyInstallationAccess,
    installationFor,
  };
}

interface NodeThreadDrain {
  listPendingTurns(): Promise<NodePendingTurn[]>;
  /** False when the turn stays pending and its thread must stop here. */
  runJob(job: NodePendingTurn): Promise<boolean>;
}

function createNodeThreadDrain(
  options: NodeTurnRelayDrainOptions,
): NodeThreadDrain | undefined {
  const {
    env,
    state,
    config,
    executeTurn,
    productTelemetry,
    shouldResolveIdentity,
    verifyInstallationAccess,
    installationFor,
  } = createNodeTurnRelayContext(options);
  if (
    state.listPendingTurns &&
    state.freezeRuntimePlan &&
    state.prepareFlueDispatch &&
    state.reconcileFlueExistingInstance &&
    state.recordFlueReceipt &&
    state.recordFlueSettlement &&
    state.matchFlueObservation &&
    state.markTurnRecoveryRequired &&
    state.recordTurnAttempt &&
    state.recordInteractionIntent &&
    state.recordSlackInteractionProgress &&
    state.markTurnDelivered &&
    state.discardTurn
  ) {
    const listPendingTurns = state.listPendingTurns.bind(state);
    const freezeRuntimePlan = state.freezeRuntimePlan.bind(state);
    const prepareFlueDispatch = state.prepareFlueDispatch.bind(state);
    const reconcileFlueExistingInstance = state.reconcileFlueExistingInstance.bind(state);
    const recordFlueReceipt = state.recordFlueReceipt.bind(state);
    const recordFlueSettlement = state.recordFlueSettlement.bind(state);
    const markTurnRecoveryRequired = state.markTurnRecoveryRequired.bind(state);
    const recordTurnAttempt = state.recordTurnAttempt.bind(state);
    const recordInteractionIntent = state.recordInteractionIntent.bind(state);
    const recordSlackInteractionProgress = state.recordSlackInteractionProgress.bind(state);
    const markTurnDelivered = state.markTurnDelivered.bind(state);
    const markTurnError = state.markTurnError?.bind(state);
    const discardTurn = state.discardTurn.bind(state);
    const turnJobView = state.turnJobView?.bind(state);
    const finishTurnStop = state.finishTurnStop?.bind(state);
    const presentationState = slackPresentationStatePort(state, env);
    const runJob = async (listed: NodePendingTurn): Promise<boolean> => {
      // The loop listed this row before the turns ahead of it ran: a stop
      // since then may have held it, or dropped it with no run (KTD2).
      const current = await turnJobView?.(listed.id);
      if (current && current.status !== 'pending') return true;
      const job = current?.job ?? listed;
      // A row a stop holds, or one an earlier run took as a follow-up, waits,
      // without spending an attempt, for that run's ending to settle or
      // release it. A stopped row with no Flue receipt must never dispatch:
      // it takes the stopped ending at once (KTD3), with no model call. As in
      // executeTurnJob.
      const gate = turnJobGate(job);
      if (gate === 'hold') {
        if (!options.state) scheduleNodeTurnRelayRetry(env, TURN_STOP_HOLD_RETRY_MS);
        return false;
      }
      const webSupport = webTurnSupport(job, Date.now(), options.webConversationLevel);
      if (webSupport === 'awaited') {
        if (!options.state) scheduleNodeTurnRelayRetry(env, WEB_CONVERSATION_SUPPORT_RETRY_MS);
        return false;
      }
      if (webSupport === 'abandoned') {
        if (markTurnError) await markTurnError(job.id);
        else await markTurnDelivered(job.id);
        logWebTurnNotRunnable();
        return true;
      }
      const stoppedBeforeDispatch = gate === 'stopped_before_dispatch';
      if (!job.turn.interactionIntent && job.progress.interactionIntent) {
        job.turn.interactionIntent = job.progress.interactionIntent;
      }
      let installationContext: SlackInstallationExecutionContext | undefined;
      if (shouldResolveIdentity) {
        try {
          installationContext = await installationFor(
            effectiveTurnSlackInstallationId(job.turn), ownBotRun(job), job.turn.channelId,
          );
          await verifyInstallationAccess(installationContext, job.turn);
        } catch (error) {
          const unavailable = normalizeSlackInstallationExecutionError(
            error,
            effectiveTurnSlackInstallationId(job.turn),
          );
          if (!isWebTurnRefusal(unavailable)) recordSlackInstallationUnavailable(unavailable);
          if (unavailable.retryable) {
            if (!options.state) {
              scheduleNodeTurnRelayRetry(env, unavailable.retryAfterMs);
            }
            console.warn(
              `[chickpea] Slack installation preflight will retry (${unavailable.reasonCode})`,
            );
            return false;
          }
          const refusedWebTurn = isWebTurnRefusal(unavailable);
          if (refusedWebTurn) {
            if (markTurnError) await markTurnError(job.id);
            else await markTurnDelivered(job.id);
            logWebTurnRefused();
          } else {
            await markTurnRecoveryRequired(job.id, 'slack_installation_unavailable');
            if (job.stop?.role !== 'stopped') new TurnFailureLog(job, job).end({ cause: 'credential_unavailable', stage: 'authorization' }, 'not_posted');
          }
          if (job.turn.interactionIntent?.disposition === 'work') {
            await state.setActiveWork(slackAgentThreadKey(job.turn, job.assignment), job.id, false);
          }
          return refusedWebTurn;
        }
      }
      const workspace = job.assignment.workspaceTurnKey !== undefined;
      const attempt = job.attempts + 1;
      let deferredTerminal = false;
      let terminalDelivered = false;
      let activeWorkKey = job.turn.interactionIntent?.disposition === 'work'
        ? slackAgentThreadKey(job.turn, job.assignment)
        : undefined;
      const holdWorkspaceTurn = async () => {
        await markTurnRecoveryRequired(job.id, workspaceTurnRecovery);
        if (activeWorkKey) await state.setActiveWork(activeWorkKey, job.id, false);
        return false;
      };
      if (workspace && job.attempts > 0) return holdWorkspaceTurn();
      await recordTurnAttempt(job.id, attempt);
      // A stop recorded after this row was read: dispatch preparation refused it.
      let stopRefused = false;
      // The turn entered its stopped ending: nothing may post a failure for it.
      let stopEnding = false;
      const flueDispatch = {
        ...(job.dispatchEnvelope ? { dispatchEnvelope: job.dispatchEnvelope } : {}),
        ...(job.dispatchReceipt ? { dispatchReceipt: job.dispatchReceipt } : {}),
        ...(job.flueSettlement ? { flueSettlement: job.flueSettlement } : {}),
        prepare: async (
          message: string,
          observation: Parameters<typeof prepareFlueDispatch>[2],
          threadImages: Parameters<typeof prepareFlueDispatch>[3],
          admittedListIds: Parameters<typeof prepareFlueDispatch>[4],
          turnEnvelope: Parameters<typeof prepareFlueDispatch>[5],
          threadFileIds: Parameters<typeof prepareFlueDispatch>[6],
          workspaceChangeTools: Parameters<typeof prepareFlueDispatch>[7],
        ) => {
          try {
            return await prepareFlueDispatch(
              job.id, message, observation, threadImages, admittedListIds, turnEnvelope, threadFileIds,
              workspaceChangeTools,
            );
          } catch (error) {
            if (!isTurnJobStopRefusal(error)) throw error;
            stopRefused = true;
            throw stopRefusedDispatch(error);
          }
        },
        reconcileExistingInstance: (uid: string) =>
          reconcileFlueExistingInstance(job.id, uid),
        recordReceipt: (receipt: Parameters<typeof recordFlueReceipt>[1]) =>
          recordFlueReceipt(job.id, receipt),
        recordSettlement: (settlement: Parameters<typeof recordFlueSettlement>[1]) =>
          recordFlueSettlement(job.id, settlement),
        markRecoveryRequired: (reason: string) =>
          markTurnRecoveryRequired(job.id, reason),
        ...(state.stageTurnInput ? { stageTurnInput: state.stageTurnInput.bind(state) } : {}),
      };
      const failureLog = new TurnFailureLog(job, flueDispatch);
      const turnLatency = {
        ...(job.enqueuedAt === undefined ? {} : { admittedAt: job.enqueuedAt }),
        ...(job.receivedAt === undefined ? {} : { receivedAt: job.receivedAt }),
        lane: 'node',
        executor: 'node',
      } as const;
      const deliverRecoveryFailure = async (reasonCode: string, error: unknown): Promise<boolean> => {
        try {
          await executeTurn(job.turn, job.assignment, env, {
            ...(installationContext
              ? { client: installationContext.client, installationContext }
              : options.client
                ? { client: options.client }
                : {}),
            turnId: job.id,
            ...(job.runId ? { runId: job.runId, runAttempt: attempt } : {}),
            turnLatency,
            ...(presentationState ? { presentationState } : {}),
            replayText: recoveryFailureTextIn(job.turn.channelId),
            replayTerminalResult: 'failure',
            onPublicMessageDelivered: (delivery) =>
              recordDeliveredSlackAgentMessage(config, job.turn, job.assignment, delivery),
            onDelivered: async () => {
              if (markTurnError) await markTurnError(job.id);
              else await markTurnDelivered(job.id);
              if (activeWorkKey) await state.setActiveWork(activeWorkKey, job.id, false);
            },
          });
          await failureLog.failed(error, 'posted');
          return true;
        } catch {
          // Same contract as the Cloudflare relay: the recovery notice shares
          // the run's V3 presentation, so an unresolved terminal makes this
          // replay throw too. Abandon it so durable repair can suspend the
          // Agent Session and clear the visible activity status.
          console.error('[chickpea] node durable recovery final failed:', { reasonCode });
          const recoveryClient = installationContext?.client ?? options.client;
          if (job.runId && recoveryClient) {
            await abandonTerminalSlackPresentationBestEffort({
              runId: job.runId,
              state: presentationState,
              client: recoveryClient,
              requireUnresolvedDelivery: true,
            });
          }
          // The thread must not end on a truncated prefix with no word.
          let posted = false;
          if (recoveryClient) {
            posted = await postRecoveryNoticeBestEffort({
              client: recoveryClient,
              state: presentationState,
              ...(job.runId ? { runId: job.runId } : {}),
              turnId: job.id,
              channelId: job.turn.channelId,
              threadTs: job.turn.threadTs,
              text: recoveryFailureTextIn(job.turn.channelId),
            });
          }
          await markTurnRecoveryRequired(job.id, reasonCode);
          await failureLog.failed(error, posted ? 'posted' : 'unknown');
          if (activeWorkKey) await state.setActiveWork(activeWorkKey, job.id, false);
          return false;
        }
      };
      const slackClient = installationContext?.client ?? options.client;
      const dispatcher = agentAskDispatcher;
      const agentAsks = createAgentAskCollector({
        turn: job.turn,
        assignment: job.assignment,
        dispatch: dispatcher ? (request) => dispatcher(request, env) : undefined,
      });
      let frontDeskHandoff: SlackFrontDeskHandoffRequest | undefined;
      // The stopped ending (KTD3), as in executeTurnJob. The state store drops
      // (and counts) the rows the stop held before anything is delivered:
      // once the turn is marked delivered, an unfinished stop would release
      // them instead. Coding workspaces run only on Cloudflare, so a Node run
      // has no coding work to stop and its note never says any may still run.
      const stoppedEnding: SlackStopEnding | undefined = finishTurnStop
        ? {
            ...(stoppedBeforeDispatch ? { beforeDispatch: true } : {}),
            ...(job.progress.usageTelemetry?.admission ? { usageAdmitted: true } : {}),
            finish: async (): Promise<SlackStopNoteFacts | undefined> => {
              stopEnding = true;
              const finished = await finishTurnStop(job.id, 'dropped');
              if (!finished) {
                stopEnding = false;
                return undefined;
              }
              if (finished.outcome === 'dropped' && slackClient) {
                await removeEndedReceipts(finished.rows, slackClient, (id, patch) =>
                  recordSlackInteractionProgress(id, patch));
              }
              return stopNoteFacts({
                finished,
                beforeDispatch: stoppedBeforeDispatch,
                progress: job.progress,
                codingRan: false,
              }).facts;
            },
          }
        : undefined;
      // R22 needs the stop known before the turn is marked delivered; one
      // recorded after the row was read is on its current row.
      const stopKnown = async (): Promise<boolean> => {
        try {
          return job.stop?.role === 'stopped' ||
            (await turnJobView?.(job.id))?.job?.stop?.role === 'stopped';
        } catch {
          return false;
        }
      };
      try {
        const runtimePlanDecision = job.runtimePlan && job.agentInstanceId
          ? {
              runtimePlan: job.runtimePlan,
              instanceId: job.agentInstanceId,
            }
          : undefined;
        await executeTurn(job.turn, job.assignment, env, {
          ...(installationContext
            ? { client: installationContext.client, installationContext }
            : options.client
              ? { client: options.client }
              : {}),
          turnId: job.id,
          usageExecutionId: `exec:${job.id}:flue`,
          ...(job.runId ? { runId: job.runId, runAttempt: attempt } : {}),
          turnLatency,
          ...(runtimePlanDecision ? { runtimePlanDecision } : {}),
          onRuntimePlan: (candidate) => freezeRuntimePlan(job.id, candidate),
          ...(state.getBoundRuntimePlan ? { getBoundRuntimePlan: state.getBoundRuntimePlan.bind(state) } : {}),
          ...(state.getThreadContinuation
            ? { getThreadContinuation: state.getThreadContinuation.bind(state) }
            : {}),
          ...(state.foldTurn
            ? {
                claimFold: state.foldTurn.bind(state),
                recordFollowUpProgress: async (id, patch) => {
                  await recordSlackInteractionProgress(id, patch);
                },
              }
            : {}),
          flueDispatch,
          failureLog,
          ...(setupWakeAdmitter ? { admitSetupWake: (request: SetupWakeRequest) => setupWakeAdmitter!(request, env) } : {}),
          ...(presentationState
            ? { presentationState, progressiveAttributionProven: true }
            : {}),
          onInteractionIntent: async (intent) => {
            await recordInteractionIntent(job.id, intent);
            if (intent.disposition !== 'work') return;
            activeWorkKey = slackAgentThreadKey(job.turn, job.assignment);
            await state.setActiveWork(activeWorkKey, job.id, true);
          },
          ...(job.progress.slackInteraction
            ? { interactionProgress: job.progress.slackInteraction }
            : {}),
          onInteractionProgress: (patch) =>
            recordSlackInteractionProgress(job.id, patch),
          onPublicMessageDelivered: (delivery) => {
            agentAsks.note(delivery);
            return recordDeliveredSlackAgentMessage(config, job.turn, job.assignment, delivery);
          },
          onFrontDeskHandoff: (request) => { frontDeskHandoff = request; },
          ...(stoppedEnding ? { stopEnding: stoppedEnding } : {}),
          ...(workspace ? { workspaceStopRecorded: async () =>
            (await turnJobView?.(job.id))?.job?.stop?.role === 'stopped' } : {}),
          ...(job.previousStop ? { previousStop: job.previousStop } : {}),
          onDeferredTerminal: async () => {
            deferredTerminal = true;
            if (activeWorkKey) await state.setActiveWork(activeWorkKey, job.id, false);
          },
          onDelivered: async (outcome) => {
            // A stop that reached a run which finished first (R22).
            const raced = outcome !== 'stopped' && await stopKnown();
            const settled = await markTurnDelivered(job.id);
            terminalDelivered = true;
            if (activeWorkKey) await state.setActiveWork(activeWorkKey, job.id, false);
            // The follow-ups this reply answered, before the thread's next turn.
            if (slackClient) await removeEndedReceipts(settled, slackClient, recordSlackInteractionProgress);
            if (outcome) {
              productTelemetry?.capture({
                event: 'run_completed',
                workspaceId: job.turn.workspaceId,
                agentId: job.assignment.agentId,
                triggerKind: 'interactive',
                outcome,
              });
            }
            if (raced && finishTurnStop && slackClient) {
              await tellStopperAlreadyFinished(
                job.turn,
                (ending) => finishTurnStop(job.id, ending),
                slackClient,
              );
            }
            // Teammates this reply asked; a stopped run asks nobody.
            if (outcome !== 'stopped' && !raced) await agentAsks.flush(outcome);
            const handoff = frontDeskHandoff;
            if (outcome === 'succeeded' && !raced && handoff && frontDeskDispatcher) {
              await frontDeskDispatcher(handoff, env).catch((error: unknown) => {
                console.warn('[chickpea] front desk hand-off dispatch failed:', errorKind(error));
              });
            }
          },
        });
        if (deferredTerminal) return true;
        if (!terminalDelivered) await markTurnDelivered(job.id);
        if (activeWorkKey) await state.setActiveWork(activeWorkKey, job.id, false);
        return true;
      } catch (error) {
        if (workspace) return terminalDelivered || holdWorkspaceTurn();
        // A web turn whose authorization was not confirmed as its dispatch was to be sent, as in executeTurnJob.
        const unstaged = error instanceof WebTurnUnstaged && webWaitOpen(job, Date.now());
        if (stopRefused || unstaged) {
          // Nothing was dispatched: give the attempt back and wait like a held
          // row. The claims and the row stay: the stopped ending ends it.
          await recordTurnAttempt(job.id, job.attempts).catch(() => undefined);
          if (activeWorkKey) await state.setActiveWork(activeWorkKey, job.id, false);
          if (!options.state) {
            scheduleNodeTurnRelayRetry(env, unstaged ? WEB_CONVERSATION_SUPPORT_RETRY_MS : TURN_STOP_HOLD_RETRY_MS);
          }
          return false;
        }
        if (stopEnding || stoppedBeforeDispatch) {
          // The stopped ending posts its note and nothing else, never a
          // failure text or recovery notice: a later attempt replays the same
          // ending, which posts the note once. Past the bound it gives up
          // quietly. As in executeTurnJob.
          if (terminalDelivered) return true;
          console.warn('[chickpea] stopped ending will retry', { causes: attemptFailureFacts(error) });
          if (attempt >= MAX_POST_DISPATCH_ATTEMPTS) {
            if (job.runId && slackClient) {
              await abandonTerminalSlackPresentationBestEffort({
                runId: job.runId,
                state: presentationState,
                client: slackClient,
                requireUnresolvedDelivery: true,
              });
            }
            if (markTurnError) await markTurnError(job.id);
            else await markTurnDelivered(job.id);
            if (activeWorkKey) await state.setActiveWork(activeWorkKey, job.id, false);
            return true;
          }
          if (activeWorkKey) await state.setActiveWork(activeWorkKey, job.id, false);
          if (!options.state) scheduleNodeTurnRelayRetry(env);
          return false;
        }
        if (flueDispatch.dispatchEnvelope) {
          console.error('[chickpea] durable reattachment failed:', {
            causes: attemptFailureFacts(error),
          });
          // The row now owns the only legal redrive: replay the same keyed
          // admission, re-read its receipt, or replay its saved settlement.
          if (activeWorkKey) await state.setActiveWork(activeWorkKey, job.id, false);
          if (error instanceof AgentPromptFailure && error.recoveryRequired) {
            console.error('[chickpea] node Flue turn requires operator reconciliation');
            return deliverRecoveryFailure('flue_dispatch_reconciliation_required', error);
          } else if (attempt >= MAX_POST_DISPATCH_ATTEMPTS) {
            console.error('[chickpea] node Flue turn exhausted durable reattachment attempts');
            return deliverRecoveryFailure('post_dispatch_attempts_exhausted', error);
          } else {
            // Production drains receive an automatic, bounded retry like the
            // Cloudflare alarm. Injected test/store drains stay caller-owned.
            if (!options.state) scheduleNodeTurnRelayRetry(env);
            console.warn('[chickpea] node Flue turn retained for durable reattachment');
          }
          return false;
        }
        // Preserve the established Node contract: a genuine delivery failure
        // releases claims so Slack can redrive; the durable row is terminal.
        await state.release(job.evtKey);
        await state.release(job.msgKey);
        await state.release(`decision:${job.msgKey}`);
        if (activeWorkKey) await state.setActiveWork(activeWorkKey, job.id, false);
        await discardTurn(job.id);
        await failureLog.failed(error, 'unknown');
        return true;
      }
    };
    return { listPendingTurns, runJob };
  }
  return undefined;
}

/** Ledger runs, interaction cleanups, presentation repairs, and management
 * receipts. Runs once per wake request and never waits on thread loops. */
async function drainNodeWakePassOnce(options: NodeTurnRelayDrainOptions): Promise<void> {
  const {
    env,
    state,
    executeTurn,
    productTelemetry,
    shouldResolveIdentity,
    verifyInstallationAccess,
    installationFor,
  } = createNodeTurnRelayContext(options);
  await drainLedgerRuns({
    state,
    work: options.work ?? getWorkStore(env),
    executeTurn,
    ...(options.client ? { client: options.client } : {}),
    ...(shouldResolveIdentity ? { resolveInstallation: installationFor, verifyInstallationAccess } : {}),
    ...(env ? { env } : {}),
    ...(productTelemetry ? { productTelemetry } : {}),
    webConversationLevel: options.webConversationLevel,
  });
  await drainSlackInteractionCleanups(
    state,
    options.client,
    env,
    shouldResolveIdentity ? installationFor : undefined,
    verifyInstallationAccess,
    options.webConversationLevel,
  );
  // A run stored with its Agent app's own bot is edited by that bot; every other run by the installation's.
  const runClient = async (workspaceId: string, turnJobId: string, channelId: string) =>
    (await installationFor(workspaceId, await state.ownBotRun?.(turnJobId), channelId)).client;
  await drainPresentationRepairs(
    state,
    options.client,
    env,
    shouldResolveIdentity ? runClient : undefined,
    options.webConversationLevel,
    shouldResolveIdentity
      ? async (root) => (await import('../web-chat/turn-fence.ts')).authorizeWebRepair(installationFor, root)
      : undefined,
  );
  await state.maintainRunPresentations?.(100);
  if (!options.state) {
    const identity = getIdentityStore(env);
    const config = getConfigStore(env);
    const work = options.work ?? getWorkStore(env);
    const presentationState = slackPresentationStatePort(state, env);
    const presentation = presentationState
      ? {
          state: presentationState,
          resolveClient: runClient,
        }
      : undefined;
    await drainManagementReceiptOutbox({
      management: getManagementStore(env),
      onDeliveredSettled: (record) => completeSettledAgentWelcomeHandoff(
        record,
        config,
        getManagementStore(env),
      ),
      onTerminalFailure: (record) => failAgentWelcomeTurn(
        record,
        presentation,
        (turnJobId) => state.markTurnError
          ? state.markTurnError(turnJobId, 'welcome')
          : state.markTurnDelivered?.(turnJobId),
        work,
      ),
      ...(setupWakeAdmitter ? { wake: (request: SetupWakeRequest) => setupWakeAdmitter!(request, env) } : {}),
      deliver: (record) => deliverManagementReceiptToSlack(record, {
        identity,
        ...(env ? { env } : {}),
        agentPresence: async (agentId) => (await config.listAgents()).find(({ id }) => id === agentId)?.slackPresence,
        scheduleAction: (actionId) => getRoutineStore(env).getScheduleAction(actionId),
        agentAppBots: () => config.listAgentAppBots(),
        onDelivered: async (deliveredRecord, delivery) => {
          try {
            await completeAgentWelcomeDelivery(
              deliveredRecord,
              delivery,
              config,
              presentation,
              work,
            );
          } finally {
            if (isAgentCreatedWelcome(deliveredRecord.receipt) &&
                deliveredRecord.receipt.turnJobId) {
              await state.markTurnDelivered?.(deliveredRecord.receipt.turnJobId);
            }
          }
        },
      }),
    }).catch(() => undefined);
    await drainNodeBoardOutbox(env, installationFor, config);
  }
}

/** The Work Board's due Slack posts; the projection loads only when one is due. The heartbeat retries what waits. */
async function drainNodeBoardOutbox(
  env: PlatformEnv | undefined,
  resolveInstallation: SlackInstallationExecutionResolver,
  config: ReturnType<typeof getConfigStore>,
): Promise<void> {
  try {
    const board = getBoardStore(env);
    if (((await board.nextOutboxDueAt()) ?? Infinity) > Date.now()) return;
    await (await import('./board-projection.ts')).drainHostBoardOutbox({ store: board, resolveInstallation, env, config });
  } catch (error) {
    console.warn('[chickpea] Work Board outbox drain failed:', errorFacts(error));
  }
}

async function drainPresentationRepairs(
  state: SlackStateStore,
  client: WebClient | undefined,
  env: PlatformEnv | undefined,
  runClient?: (workspaceId: string, turnJobId: string, channelId: string) => Promise<WebClient>,
  webConversationLevel?: number,
  authorizeWebTurn?: Parameters<typeof drainSlackPresentationRepairs>[0]['authorizeWebTurn'],
): Promise<void> {
  const presentationState = slackPresentationStatePort(state, env);
  if (!state.listRunPresentationsForRepair || !presentationState) return;
  const presentations = (await state.listRunPresentationsForRepair())
    .filter((presentation) => presentation.schemaVersion === 3);
  await drainSlackPresentationRepairs({
    presentations,
    state: presentationState,
    webConversationLevel,
    authorizeWebTurn,
    resolveClient: async (workspaceId, turnJobId, _owner, channelId) => {
      if (client) return client;
      if (runClient) return runClient(workspaceId, turnJobId, channelId);
      return getClient(env);
    },
    onFailure: (_presentation, error) => {
      console.warn('[chickpea] Slack presentation repair failed:', {
        ...errorFacts(error), repairCode: slackPresentationRepairFailureCode(error),
      });
    },
  });
}

async function drainSlackInteractionCleanups(
  state: SlackStateStore,
  client: WebClient | undefined,
  env: PlatformEnv | undefined,
  resolveInstallation?: SlackInstallationExecutionResolver,
  verifyInstallationAccess: SlackInstallationAccessVerifier = verifySlackInstallationTurnAccess,
  webConversationLevel?: number,
): Promise<void> {
  if (!state.listPendingSlackInteractionCleanups || !state.recordSlackInteractionProgress) {
    return;
  }
  const jobs = await state.listPendingSlackInteractionCleanups();
  if (jobs.length === 0) return;
  for (const job of jobs) {
    if (!job.progress.slackInteraction) continue;
    const support = webTurnSupport(job, Date.now(), webConversationLevel);
    if (support === 'abandoned') {
      await state.recordSlackInteractionProgress(job.id, closedInteractionCleanup(job.progress.slackInteraction));
    }
    if (support !== 'supported') continue;
    try {
      const installationContext = client || !resolveInstallation
        ? undefined
        : await resolveInstallation(effectiveTurnSlackInstallationId(job.turn), ownBotRun(job), job.turn.channelId);
      if (installationContext) await verifyInstallationAccess(installationContext, job.turn);
      const slack = client ?? installationContext?.client ?? await getClient(env);
      await repairSlackInteractionProgress(
        job.turn,
        job.assignment,
        job.progress.slackInteraction,
        slack,
        (patch) => state.recordSlackInteractionProgress?.(job.id, patch),
      );
    } catch (error) {
      if (isWebTurnRefusal(error)) {
        await state.recordSlackInteractionProgress(job.id, closedInteractionCleanup(job.progress.slackInteraction));
        continue;
      }
      console.warn('[chickpea] Slack interaction cleanup retry failed:', errorFacts(error));
    }
  }
}

async function drainLedgerRuns(input: {
  state: SlackStateStore;
  work: WorkStore;
  executeTurn: LedgerSlackTurnExecutor;
  client?: WebClient;
  resolveInstallation?: SlackInstallationExecutionResolver;
  verifyInstallationAccess?: SlackInstallationAccessVerifier;
  env?: PlatformEnv;
  productTelemetry?: ProductTelemetryCapture;
  webConversationLevel?: number | undefined;
}): Promise<void> {
  const { state, work } = input;
  if (
    !state.getPendingTurnByRunId ||
    !state.freezeRuntimePlan ||
    !state.prepareFlueDispatch ||
    !state.reconcileFlueExistingInstance ||
    !state.recordFlueReceipt ||
    !state.recordFlueSettlement ||
    !state.markTurnRecoveryRequired ||
    !state.recordTurnAttempt ||
    !state.recordInteractionIntent ||
    !state.recordSlackInteractionProgress ||
    !state.markTurnDelivered ||
    !state.markTurnError
  ) return;
  const driver = new DurableRunDriver(work, {
    ownerId: 'node_ledger_run_driver',
    authorityEpoch: 1,
    leaseDurationMs: 30_000,
    maxClaims: 4,
    concurrency: 4,
    handle: createLedgerSlackRunHandler({
      work,
      turns: {
        getPendingByRunId: state.getPendingTurnByRunId.bind(state),
        freezeRuntimePlan: state.freezeRuntimePlan.bind(state),
        ...(state.getBoundRuntimePlan ? { getBoundRuntimePlan: state.getBoundRuntimePlan.bind(state) } : {}),
        ...(state.getThreadContinuation
          ? { getThreadContinuation: state.getThreadContinuation.bind(state) }
          : {}),
        ...(state.stageTurnInput ? { stageTurnInput: state.stageTurnInput.bind(state) } : {}),
        prepareFlueDispatch: state.prepareFlueDispatch.bind(state),
        reconcileFlueExistingInstance: state.reconcileFlueExistingInstance.bind(state),
        recordFlueReceipt: state.recordFlueReceipt.bind(state),
        recordFlueSettlement: state.recordFlueSettlement.bind(state),
        markRecoveryRequired: state.markTurnRecoveryRequired.bind(state),
        recordAttempt: state.recordTurnAttempt.bind(state),
        recordInteractionIntent: state.recordInteractionIntent.bind(state),
        recordSlackInteractionProgress: async (id, patch) => {
          await state.recordSlackInteractionProgress?.(id, patch);
        },
        markDelivered: state.markTurnDelivered.bind(state),
        markError: state.markTurnError.bind(state),
      },
      executeTurn: input.executeTurn,
      ...(slackPresentationStatePort(state, input.env)
        ? { presentationState: slackPresentationStatePort(state, input.env)! }
        : {}),
      setActiveWork: (key, generation, active) =>
        state.setActiveWork(key, generation, active),
      onPublicMessageDelivered: (turn, assignment, delivery) =>
        recordDeliveredSlackAgentMessage(
          getConfigStore(input.env),
          turn,
          assignment,
          delivery,
        ),
      ...(input.client ? { client: input.client } : {}),
      ...(input.resolveInstallation ? { resolveInstallation: input.resolveInstallation } : {}),
      ...(input.verifyInstallationAccess
        ? { verifyInstallationAccess: input.verifyInstallationAccess }
        : {}),
      ...(input.env ? { platformEnv: input.env } : {}),
      ...(input.productTelemetry ? { productTelemetry: input.productTelemetry } : {}),
      webConversationLevel: input.webConversationLevel,
    }),
  });
  await driver.drain();
}
