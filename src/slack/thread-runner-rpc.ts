import type { TypedActivityStatus } from '../activity/status.ts';
import type { RuntimePlanV2 } from '../agents/runtime-plan.ts';
import type {
  StateRpcResult,
  TurnProgress,
  TurnPullRequestProgress,
} from '../config/state-rpc.ts';
import type { UsagePersistenceEvent } from '../usage/runtime-recorder.ts';
import type { WorkspaceInstallation } from '../config/types.ts';
import type { SlackCredentialControl, SlackCredentialRevision } from '../identity/types.ts';
import { installationObjectName } from '../config/installation-scope.ts';
import { RUN_REVIEW_PSEUDONYM_SETTING } from '../review/capture.ts';
import { runReviewConfigured } from '../review/port.ts';
import type { AdmissionStatusMark } from './admission-activity.ts';
import type { AdmissionAgentWake } from './admission-agent-wake.ts';
import { SLACK_SETTING_KEYS } from './credentials.ts';
import { GATEWAY_DEPLOYMENT_IDENTITY_SETTING } from './gateway/identity.ts';
import { GATEWAY_BINDING_SETTING } from './gateway/settings.ts';
import type { CarriedGatewayIdentity } from './installation-execution.ts';
import type { SlackInteractionIntent } from './interaction-intent.ts';
import type { MidRunReplyOutcome, MidRunReplyRequest } from './midrun-reply.ts';
import type {
  SlackPresentationTransitionInput,
  SlackPresentationTransitionResult,
  SlackRunPresentation,
} from './run-presentations.ts';
import type {
  FrozenRuntimePlanDecision,
  SlackThreadContinuation,
  TurnEndedRow,
  TurnFoldClaim,
  TurnFoldRequest,
  TurnStopNotice,
} from './turn-job-types.ts';
import type { RunnerTurnJobView } from './turn-jobs.ts';
import type { SlackRunFactsView } from './status-registry.ts';
import type { ThreadRunnerJob, ThreadRunnerStatus } from './thread-runner-jobs.ts';

/**
 * Per-turn state-store operations a thread runner makes over one RPC method
 * (`TagStateRpc.threadRunnerTurn`): the turn-row writes the existing Slack
 * state RPCs do not cover. Each is called a bounded number of times per turn,
 * never per poll. Entries are `[input, result]`; results use null for none.
 */
export interface ThreadRunnerTurnOps {
  /** The authoritative row, read before the runner runs or reattaches. */
  view: [{ id: string }, RunnerTurnJobView];
  /**
   * `view` plus what the turn reads from the state store before its first
   * Slack status (the installation record, the gateway settings, the public
   * URL, the thread's session generation), so a runner starts a turn with
   * one round trip.
   */
  begin: [{
    id: string;
    /**
     * The runner's web conversation level (web-conversation-support.ts). A
     * runner from before the field sends none, which the store reads as 0,
     * and a store from before it ignores it. The store hands a web turn to no
     * runner below the level it needs: the call fails while the turn waits,
     * and answers with the ended row once the wait is over.
     */
    webConversationLevel?: number;
  }, RunnerTurnBegin];
  /**
   * The Worker version the state store serves (null: unknown). Reads no
   * storage; a running turn's runner asks every few seconds to learn that a
   * code update replaced its own version (see thread-runner-loop.ts).
   */
  servingVersion: [object, string | null];
  /**
   * Whether this store runs code that applies the workspace's Agent-apps mode
   * (always true). A store on code from before the mode refuses the kind as
   * unknown, so Admin holds turning the mode on until the store restarts.
   */
  knowsAgentAppsMode: [object, true];
  /**
   * This store's web conversation level (see web-conversation-report.ts). A
   * store on code from before the question refuses the kind as unknown,
   * which its asker reads as 0.
   */
  webConversationLevel: [object, number];
  recordAttempt: [{ id: string; attempts: number }, null];
  recordPullRequest: [{ id: string; pullRequest: TurnPullRequestProgress }, TurnProgress | null];
  freezeRuntimePlan: [{ id: string; candidate: RuntimePlanV2 }, FrozenRuntimePlanDecision];
  getBoundRuntimePlan: [{
    continuityKey: string;
    beforeMessageTs: string;
    actorMembershipId: string;
    agentId: string;
  }, RuntimePlanV2 | null];
  getThreadContinuation: [{
    continuityKey: string;
    instanceId: string;
    beforeMessageTs: string;
  }, SlackThreadContinuation | null];
  /** Claim a head's follow-ups (TurnJobStoreLogic.fold); a replay returns the same rows. */
  fold: [{ request: TurnFoldRequest }, TurnFoldClaim];
  recordUsagePersistence: [{ id: string; event: UsagePersistenceEvent }, TurnProgress | null];
  recordInteractionIntent: [{ id: string; intent: SlackInteractionIntent }, TurnProgress | null];
  /** The follow-ups that ended with the turn (SlackStateLogic.endTurn); null from an older state store. */
  markDelivered: [{ id: string }, TurnEndedRow[] | null];
  markError: [{ id: string }, null];
  markCodingActiveWork: [{ key: string; generation: string }, null];
  isCodingActiveWork: [{ key: string; generation: string }, boolean];
  /** Write the runner's presentation back for the state store's readers. */
  putPresentation: [{ presentation: SlackRunPresentation }, boolean];
}

export interface RunnerTurnBegin {
  view: RunnerTurnJobView;
  /** The pending turn's workspace installation, when there is one. */
  installation?: WorkspaceInstallation;
  /** runnerPrefetchedSettings() values; null when unset. */
  settings: Record<string, string | null>;
  /**
   * The newest session generation the state store holds for the turn's Slack
   * thread (null when none), which the turn's first activity status checks.
   * Absent when the turn has no V3 presentation or the state store predates it.
   */
  latestThreadSessionGeneration?: number | null;
  slackCredentials?: {
    identityId: string;
    control: SlackCredentialControl | null;
    active: SlackCredentialRevision | null;
  };
  /** The Worker version the state store serves (see `servingVersion`). */
  servingVersion?: string;
}

/**
 * Settings a turn reads before its first Slack status: those a gateway
 * installation's execution context reads, and the stored public URL.
 */
export const RUNNER_PREFETCHED_SETTINGS: readonly string[] = [
  GATEWAY_BINDING_SETTING,
  GATEWAY_DEPLOYMENT_IDENTITY_SETTING,
  SLACK_SETTING_KEYS.publicUrl,
];

/** RUNNER_PREFETCHED_SETTINGS, and the run review key where the host captures runs. */
export function runnerPrefetchedSettings(): readonly string[] {
  return runReviewConfigured()
    ? [...RUNNER_PREFETCHED_SETTINGS, RUN_REVIEW_PSEUDONYM_SETTING]
    : RUNNER_PREFETCHED_SETTINGS;
}

export type ThreadRunnerTurnKind = keyof ThreadRunnerTurnOps;

export type ThreadRunnerTurnOp<K extends ThreadRunnerTurnKind = ThreadRunnerTurnKind> =
  K extends ThreadRunnerTurnKind ? { kind: K } & ThreadRunnerTurnOps[K][0] : never;

export type ThreadRunnerTurnResult<K extends ThreadRunnerTurnKind> = ThreadRunnerTurnOps[K][1];

/** What the state store hands a thread runner with each turn it dispatches. */
export interface ThreadRunnerJobPayload {
  /**
   * The turn's presentation as the state store held it at hand-off. The
   * runner keeps the authoritative copy from then on.
   */
  presentation?: SlackRunPresentation;
  /**
   * The gateway bot identity the state store verified within the window
   * (installation-execution.ts), taken into the runner's cache instead of an
   * `auth.test` of its own. Absent from an older state store, or when the
   * state store holds no fresh verification: the runner verifies as before.
   * Never stored: `admit` keeps no payload.
   */
  gatewayIdentity?: CarriedGatewayIdentity;
  /**
   * The wake the state store sent the turn's Agent object as it handed the
   * turn over (admission-agent-wake.ts). Kept in memory for the turn's first
   * attempt, whose freeze then sends no second wake to that object. Absent
   * from an older state store: the freeze wakes it as before. Never stored.
   */
  agentWake?: AdmissionAgentWake;
  /**
   * The status write the state store made before the hand-off
   * (admission-activity.ts), for the first attempt's `turn_latency` only:
   * whether the status showed is the presentation's to say. Absent from an
   * older state store, or when it made none. Never stored.
   */
  admissionStatus?: AdmissionStatusMark;
}

/** The RPC surface of one `SlackThreadRunner` (see thread-runner.ts). */
export interface SlackThreadRunnerRpc {
  /**
   * Activate the runner while the state store admits a delivery whose turn
   * it will hand here (sent at receipt, never awaited). `sentAt` is the state
   * store's clock and `turnJobId` the turn the delivery would become. Stores
   * nothing.
   */
  wake(sentAt: number, turnJobId?: string): Promise<void>;
  /**
   * Persist a hand-off. `refused` (a reason token) means the runner did not
   * take the job, so the state store keeps it a hand-off and retries.
   */
  admit(job: ThreadRunnerJob): Promise<{ admitted: boolean; refused?: string }>;
  status(): Promise<ThreadRunnerStatus>;
  /** Activity the agent observed for a turn this runner executes. */
  observedStatus(
    instanceId: string,
    submissionId: string,
    status: TypedActivityStatus,
  ): Promise<StateRpcResult<null>>;
  /**
   * A reply the Agent wrote mid-run for a turn this runner executes (see
   * midrun-reply.ts): posted by the turn's presenter, or refused with a reason.
   */
  midRunReply(
    instanceId: string,
    submissionId: string,
    request: MidRunReplyRequest,
  ): Promise<MidRunReplyOutcome>;
  /**
   * A turn's run facts (start, fixed-copy step, last progress and the bucketed
   * time since it), for a check-in; null when the turn has not started here.
   */
  runFacts(turnJobId: string): Promise<StateRpcResult<SlackRunFactsView | null>>;
  /**
   * A stop of one of this runner's turns, from the state store's stop outbox
   * (KTD2): persisted here, the turn's Flue instance aborted while its
   * submission is unsettled, and the stopped path left to the runner's
   * alarm. `acknowledged: false` (or a rejection) leaves the notice owed.
   */
  stop(notice: TurnStopNotice): Promise<{ acknowledged: boolean }>;
  /**
   * The authoritative presentation of one of this runner's turns, for effects
   * the state store applies from outside the turn (an Agent welcome).
   */
  presentationGet(runId: string): Promise<StateRpcResult<SlackRunPresentation | null>>;
  presentationTransition(
    input: SlackPresentationTransitionInput,
  ): Promise<StateRpcResult<SlackPresentationTransitionResult>>;
}

interface ThreadRunnerNamespace {
  getByName(name: string): SlackThreadRunnerRpc;
}

/** The runner of one thread key, or undefined without the binding. */
export function threadRunnerStub(
  env: Record<string, unknown> | undefined,
  threadKey: string,
): SlackThreadRunnerRpc | undefined {
  const namespace = env?.SLACK_THREAD_RUNNER as ThreadRunnerNamespace | undefined;
  if (!namespace || typeof namespace.getByName !== 'function') return undefined;
  return namespace.getByName(installationObjectName(env, threadKey));
}
