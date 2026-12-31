import { openStateDb, type NodeStateDb } from '../state/node-state-db.ts';
import type { StoreFallbackReason } from '../config/store-fallback.ts';
import { addColumnIfMissing } from '../state/schema-links.ts';
import { schemaInstallRequired, type StateDb } from '../state/state-db.ts';
import { WorkStoreLogic } from '../work/store.ts';
import type { AdmitShadowRunInput, RunId, ShadowRunAdmission } from '../work/types.ts';
import type {
  SlackInteractionProgressPatch,
  SlackRuntimeDrainCounts,
  SlackTurnRecoveryItem,
} from '../config/state-rpc.ts';
import {
  TurnJobStoreLogic,
  type PendingTurnJob,
  type RunnerTurnJobView,
  type SlackLatestAgentTurnQuery,
  type SlackMessageQuery,
  type SlackProposalApprovalQuery,
  type SlackProposalApprovalTurn,
  type SlackTypedMessage,
} from './turn-jobs.ts';
import type {
  TurnDirectThreadQuery,
  TurnEndedRow,
  TurnFoldClaim,
  TurnFoldRequest,
  TurnJob,
  TurnMidRunReceipt,
  TurnSteeringDecision,
  TurnSteeringInterception,
  TurnSteeringRequest,
  TurnStopFinish,
  TurnStopNotice,
} from './turn-job-types.ts';
import type { SlackRunFactsView } from './status-registry.ts';
import type { SlackInboundEnvelope } from './transport/types.ts';
import type {
  FlueDispatchReceiptV1,
  FlueObservationTarget,
  FlueSettlementCheckpointV1,
  FlueTurnObservationV1,
  FrozenRuntimePlanDecision,
  SlackAgentBinding,
  SlackAgentBindingExpectation,
  SlackThreadContinuation,
} from './turn-job-types.ts';
import type { RuntimePlanV2 } from '../agents/runtime-plan.ts';
import { CHICKPEA_AGENT_ID } from '../config/agent-id.ts';
import { AWAITING_OWN_APP } from '../config/types.ts';
import type { SlackInteractionIntent } from './interaction-intent.ts';
import {
  SlackRunPresentationStoreLogic,
  type SlackAppendBooking,
  type SlackAppendReservation,
  type SlackReadMethod,
  type SlackPresentationActivity,
  type SlackPresentationOwner,
  type SlackPresentationTransitionInput,
  type SlackPresentationTransitionResult,
  type SlackPresentationSummary,
  type SlackPresentationRoot,
  type SlackRunPresentation,
} from './run-presentations.ts';
import { localSlackStateStore } from './local-state-store.ts';
import {
  ACTIVE_WORK_TTL_MS,
  CLAIM_TTL_MS,
  CODING_ACTIVE_WORK_TTL_MS,
  THREAD_TTL_MS,
} from './state-limits.ts';
import { slackTimestampUnits } from './thread-context.ts';
import { decideEdit, editTurnJobId, type SlackEditRefusal, type SlackMessageEdit } from './edits.ts';
import { prepareSlackShadowAdmission } from './work-admission.ts';
import { SqliteGatewayInboxStore } from './gateway/node-inbox-store.ts';
import {
  UiSurfaceStoreLogic,
  type UiSurfaceClaim,
  type UiSurfaceRpcRequest,
  type UiSurfaceRpcResponse,
} from './ui/surface-store.ts';
import type { UiNamespace } from './ui/surface.ts';
import type { SlackSpeaker } from './speaker.ts';
import type { SlackRunSpeaker } from './installation-execution.ts';
import { refuseWebConversation, refuseWebCoordinates } from './web-conversation-id.ts';
import type { WebChatStoreLogic } from '../web-chat/store.ts';
import type {
  WebRetirementRequest, WebRetirementResponse, WebTurnAdmissionRequest, WebTurnAdmissionResponse,
} from '../web-chat/types.ts';

export {
  ACTIVE_WORK_TTL_MS,
  CLAIM_TTL_MS,
  CODING_ACTIVE_WORK_TTL_MS,
  THREAD_TTL_MS,
} from './state-limits.ts';

export interface SlackCanonicalAdmissionInput {
  evtKey: string;
  msgKey: string;
  threadKey: string;
  admission: AdmitShadowRunInput;
  turnJob?: TurnJob;
  /**
   * A typed stop or check-in for this message's thread (KTD1). Decided after
   * the claims and before the Work admission, in the same transaction: when
   * the thread's run takes it, no Run or TurnJob is written, so a stop right
   * after the thread's first message is never queued as an ordinary turn.
   * A run of another Agent than the request's (`other_agent`, R3) takes it
   * too, with nothing recorded: admission checks the sender against that
   * Agent before deciding it again.
   */
  steering?: Extract<TurnSteeringRequest, { kind: 'stop' | 'check_in' }>;
  /**
   * An eligible ordinary message's 👀 (R12, KTD9): when its thread (the stop
   * thread key) has an undelivered run, `turnJob` is written with Chickpea's
   * receipt for it in the same transaction, and the result says so. Admission
   * adds the reaction only for a receipt recorded here, so a 👀 it adds always
   * has a turn that removes it.
   */
  midRun?: { threadKey: string; receipt: TurnMidRunReceipt };
  /**
   * An Agent-to-Agent ask (`turnJob.turn.agentAsk`) is written only while
   * its exchange has admitted fewer asks than this, counted in the same
   * transaction. Past it the claims stay held and nothing else is written.
   */
  agentAskLimit?: number;
  presentation?: {
    schemaVersion: 3;
    root: SlackPresentationRoot;
    owner: SlackPresentationOwner;
    sessionGeneration: number;
    currentActivity?: SlackPresentationActivity;
    taskLabels?: readonly string[];
  };
  /**
   * A click's first-wins surface claim, committed with its TurnJob so a
   * refused or duplicate admission never consumes the control.
   */
  uiSurfaceClaim?: UiSurfaceClaim & { namespace: UiNamespace };
}

export function slackSessionGenerationFromTimestamp(messageTs: string): number {
  if (!/^\d+\.\d{6}$/.test(messageTs)) {
    throw new Error('Slack session generation requires a microsecond timestamp.');
  }
  const units = slackTimestampUnits(messageTs);
  if (units === null || units < 1n || units > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error('Slack session generation exceeds the safe integer range.');
  }
  return Number(units);
}

/**
 * The visible owner of a run, from the speaker its admission chose. The
 * Agent app's own bot already carries the Agent's name and icon; Chickpea's
 * bot posts under the Agent's persona. For an Agent with its own app that
 * persona does not wait on the app's health: Chickpea's bot speaks for it
 * exactly where the app cannot.
 */
export function selectSlackPresentationOwner(input: {
  installationHealth: 'pending' | 'healthy' | 'needs_attention' | 'revoked';
  agentId: string;
  agentName: string;
  speaker: SlackSpeaker;
  conversationKind?: 'im' | 'mpim' | 'channel';
  avatarUrl?: string;
  slackPresence?: {
    kind?: 'user_group' | 'agent_app';
    desiredState: 'unpublished' | 'active' | 'disabled';
    health: 'unpublished' | 'pending' | 'healthy' | 'needs_attention';
    errorCode?: string;
    avatar: { revision: number };
  };
}): SlackPresentationOwner {
  if (input.agentId === CHICKPEA_AGENT_ID) return { kind: 'chickpea' };
  if (input.speaker.kind === 'own_bot') return { kind: 'agent_app', agentName: input.agentName };
  const presence = input.slackPresence;
  // A routed private DM does not need a published Slack user group:
  // a draft's, or one not in Slack yet while it waits for its own app.
  // Admission has already checked private use; retain Channel publication gates.
  const privateUnpublished = input.conversationKind === 'im' && (
    (presence?.desiredState === 'unpublished' && presence.health === 'unpublished') ||
    presence?.errorCode === AWAITING_OWN_APP
  );
  if (
    input.installationHealth !== 'healthy' ||
    !input.avatarUrl ||
    !presence ||
    (presence.kind !== 'agent_app' && !privateUnpublished &&
      (presence.desiredState !== 'active' || presence.health !== 'healthy')) ||
    !Number.isSafeInteger(presence.avatar.revision) ||
    presence.avatar.revision < 1
  ) {
    return { kind: 'chickpea' };
  }
  return {
    kind: 'selected_agent',
    persona: {
      name: input.agentName,
      avatarUrl: input.avatarUrl,
      avatarRevision: presence.avatar.revision,
    },
  };
}

/**
 * An edit's admission (SlackStateLogic.admitEdit): its row, written now or
 * by an earlier delivery of the same edit and still undelivered, or why it
 * steers nothing.
 */
export type SlackEditAdmission =
  | { outcome: 'admitted' | 'already_admitted'; job: TurnJob }
  | { outcome: 'refused'; reason: SlackEditRefusal };

export type SlackCanonicalAdmissionResult =
  | { claimed: false }
  /** `midRunReceipt`: the TurnJob was written with its `midRun` receipt. */
  | { claimed: true; admission: ShadowRunAdmission; midRunReceipt?: true }
  /** The thread's run took the message's `steering`; its claims are held. */
  | { claimed: true; steered: TurnSteeringInterception }
  /** The ask's exchange used every ask it may (`agentAskLimit`); its claims are held. */
  | { claimed: true; agentAskLimitReached: true }
  /** The asked Agent's earlier ask in this thread has not started; it will read this message. */
  | { claimed: true; agentAskCoalesced: true };

/**
 * Application-owned duplicate-admission store.
 *
 * `@flue/slack` deliberately does NOT dedupe Events API retries or the
 * app_mention + message fan-out (Slack delivers both for a single mention).
 * The channel claims each event before dispatch and releases on failure so a
 * Slack retry can re-drive the turn.
 *
 * All public store interfaces are async: the Node backend answers from local
 * SQLite (the awaits resolve immediately), while the Cloudflare backend calls
 * into a Durable Object over RPC. Consumers are written against the async
 * shape so the two backends are interchangeable.
 */
export interface SlackClaimStore {
  /** Resolves true if the key was newly claimed; false if it was already held. */
  claim(key: string): Promise<boolean>;
  /** Release a previously claimed key so a retry can re-claim it. */
  release(key: string): Promise<void>;
}

/**
 * Registry of thread keys this app has actively started (via a mention or DM).
 * It gates implicit thread replies: a reply whose thread was never started is
 * ignored (scenario S13).
 */
export interface SlackThreadRegistry {
  /** Mark a thread key as started so its later implicit replies are admitted. */
  start(key: string): Promise<void>;
  /** True if a mention/DM already started this thread. */
  has(key: string): Promise<boolean>;
  isActiveWork(key: string): Promise<boolean>;
  setActiveWork(key: string, generation: string, active: boolean): Promise<void>;
}

/**
 * A direct installation's verified Slack delivery, as the Worker tells the
 * state store of it at receipt (SlackStateStore.noteDelivery): the delivery's
 * envelope and the Worker's clock when it verified the delivery.
 */
export interface SlackDeliveryNote extends SlackInboundEnvelope {
  receivedAt: number;
}

/** A direct installation's verified delivery, for its state store to admit (TagStateStore.admitSlackDelivery). */
export interface SlackDirectDelivery extends SlackInboundEnvelope {
  /** The Slack app whose signing secret verified it. Never the secret. */
  appId: string;
  /** When the host received Slack's request (slackReceiptAt). */
  receivedAt: number;
}

export type SlackDirectDeliveryResult =
  /** Admission ran to its end: a turn, a duplicate, an ignored message, or a refusal said in Slack. */
  | { outcome: 'processed' }
  /** The installation serves nothing now: recovery only, or no direct installation of this app. */
  | { outcome: 'refused'; reason: 'recovery_only' | 'installation' };

/** What the Worker learns: the store's answer, or that it could not take the call and the Worker admits it. */
export type SlackDirectDeliveryAdmission =
  | SlackDirectDeliveryResult
  | { outcome: 'fallback'; reason: StoreFallbackReason };

/**
 * A front desk hand-off decided inside Chickpea's run, as its thread runner
 * tells the state store of it (SlackStateStore.noteFrontDeskHandoff): the
 * person's root DM message, the Agent it goes to, and the runner's clock at
 * the decision.
 */
export interface SlackFrontDeskHandoffNote {
  workspaceId: string;
  channelId: string;
  threadTs: string;
  messageTs: string;
  agentId: string;
  decidedAt: number;
}

export type SlackWebTurnAdmissionRequest = WebTurnAdmissionRequest<SlackCanonicalAdmissionInput>;
export type SlackWebTurnAdmissionResponse = WebTurnAdmissionResponse<SlackCanonicalAdmissionResult>;

/** The combined claims + thread-registry surface the Slack channel consumes. */
export interface SlackStateStore extends SlackClaimStore, SlackThreadRegistry {
  admitCanonical(input: SlackCanonicalAdmissionInput): Promise<SlackCanonicalAdmissionResult>;
  /**
   * Admits work into a web conversation (WebChatStoreLogic.admitTurn): the
   * canonical admission, in a transaction that first checks the
   * conversation's generation is live. Only web conversations use it, so a
   * store from before it admits nothing into one.
   */
  admitWebTurn?(request: SlackWebTurnAdmissionRequest): Promise<SlackWebTurnAdmissionResponse>;
  /** New chat (WebChatStoreLogic.retirement). */
  retireWebChat?(request: WebRetirementRequest): Promise<WebRetirementResponse>;
  /**
   * Cloudflare, the direct path: a verified delivery was received at the
   * Worker, which goes on to admit it over this store. The state store wakes
   * the runner the turn will be handed to, keeps the receipt time for that
   * turn, and verifies the installation's identity before the admission
   * status write asks for it (TagStateStore.noteSlackDelivery). Never awaited
   * on the request path; nothing here changes what the Worker admits.
   */
  noteDelivery?(note: SlackDeliveryNote): Promise<void>;
  /** CHICKPEA_SLACK_ADMISSION=store: the store admits it (admitSlackDelivery); on `fallback` the Worker does. */
  admitDelivery?(delivery: SlackDirectDelivery): Promise<SlackDirectDeliveryAdmission>;
  /**
   * Cloudflare, a thread runner: Chickpea's run decided to hand its root DM
   * to an Agent, about two seconds before that Agent's takeover turn is
   * admitted. The state store wakes the runner the takeover will be handed to
   * and keeps the decision time as that turn's receipt
   * (TagStateStore.noteFrontDeskHandoff). Never awaited on the run's path;
   * nothing here changes what is admitted.
   */
  noteFrontDeskHandoff?(note: SlackFrontDeskHandoffNote): Promise<void>;
  /** Admit a person's edit of a message whose turn is queued or running (SlackStateLogic.admitEdit). */
  admitEdit?(edit: SlackMessageEdit): Promise<SlackEditAdmission>;
  /** Node fallback when Slack truth cannot authorize a canonical Work/Run. */
  enqueueTurn?(job: TurnJob): Promise<boolean>;
  /**
   * Decide a matched stop or check-in (or report a plain message) against the
   * thread's undelivered rows in one transaction; `enqueue` is inserted in
   * that transaction when the thread has nothing to steer (KTD1).
   */
  steerTurn?(request: TurnSteeringRequest, enqueue?: TurnJob): Promise<TurnSteeringDecision>;
  /** The stopped ending: drop (or, on a completion race, release) the rows the stop holds. */
  finishTurnStop?(headId: string, outcome: 'dropped' | 'released'): Promise<TurnStopFinish | undefined>;
  /** Claim a head's follow-ups (TurnJobStoreLogic.fold); a replay returns the same rows. */
  foldTurn?(request: TurnFoldRequest): Promise<TurnFoldClaim>;
  /** The newest message a head's run has read (TurnJobStoreLogic.readThrough). */
  turnReadThrough?(headId: string): Promise<string | undefined>;
  /**
   * The sender's threads of one DM channel whose run is undelivered (stop
   * thread keys, at most two), for a top-level stop or check-in in a DM.
   */
  runningDirectThreads?(query: TurnDirectThreadQuery): Promise<string[]>;
  /**
   * Run facts of a turn the state store's own executor runs (the alarm
   * executor, the Node relay), for a check-in; a runner's turn asks its runner.
   */
  runFacts?(turnJobId: string): Promise<SlackRunFactsView | undefined>;
  resumeTurnAfterOAuth?(originalTaskId: string, continuationId: string): Promise<boolean>;
  pinAgentBinding(
    input: SlackAgentBinding,
    expected?: SlackAgentBindingExpectation,
  ): Promise<SlackAgentBinding>;
  getAgentBinding(continuityKey: string): Promise<SlackAgentBinding | undefined>;
  getBoundRuntimePlan?(continuityKey: string, beforeMessageTs: string, actorMembershipId: string, agentId: string): Promise<RuntimePlanV2 | undefined>;
  getThreadContinuation?(
    continuityKey: string,
    instanceId: string,
    beforeMessageTs: string,
  ): Promise<SlackThreadContinuation | undefined>;
  /** Node: the durable copy of a staged turn input (Cloudflare stages in the agent object). */
  stageTurnInput?(json: string): Promise<void>;
  /** Node, synchronous: an agent render in the host process reads its staged turn input here. */
  readTurnInputJson?(turnJobId: string): string | undefined;
  runtimeDrainCounts(): Promise<SlackRuntimeDrainCounts>;
  countPendingDeliveriesForWorkspace(workspaceId: string): Promise<number>;
  /** Node-only durable legacy relay operations; Cloudflare owns these in its DO alarm. */
  listPendingTurns?(): Promise<PendingTurnJob[]>;
  /**
   * The authoritative row of one turn (pending with its checkpoints, settled,
   * or missing), which the Node relay reads again before it runs a row it
   * listed earlier, since a stop may have held or dropped it meanwhile.
   */
  turnJobView?(id: string): Promise<RunnerTurnJobView>;
  /**
   * A retained turn's run, delivered or not, when its stored speaker is its
   * Agent app's own bot, so a repair edits with that bot.
   */
  ownBotRun?(id: string): Promise<SlackRunSpeaker | undefined>;
  /**
   * The Node relay's stop outbox pass (KTD2): offer every due stop notice to
   * `receive`, whose true acknowledges it (false or a rejection retries it
   * with a backoff). Resolves with when the next owed notice falls due.
   */
  deliverStopNotices?(
    receive: (notice: TurnStopNotice) => Promise<boolean>,
  ): Promise<number | undefined>;
  getPendingTurnByRunId?(runId: string): Promise<PendingTurnJob | undefined>;
  freezeRuntimePlan?(
    id: string,
    candidate: RuntimePlanV2,
  ): Promise<FrozenRuntimePlanDecision>;
  prepareFlueDispatch?(
    id: string,
    message: string,
    observation: FlueTurnObservationV1,
    threadImages?: readonly import('./thread-images.ts').ThreadImageRecord[],
    admittedListIds?: readonly string[],
    turnEnvelope?: import('../agents/turn-envelope.ts').TurnEnvelopeV1,
    threadFileIds?: readonly string[],
    workspaceChangeTools?: boolean,
  ): Promise<import('./turn-job-types.ts').FlueDispatchEnvelopeV1>;
  /** The settings envelope frozen with this turn's dispatch, if any. */
  getTurnEnvelope?(id: string): Promise<import('../agents/turn-envelope.ts').TurnEnvelopeV1 | undefined>;
  /**
   * Record a coding workspace's Sandbox or coding worker in the installation's
   * object inventory before addressing it. Only a deployment serving many
   * installations (Cloudflare) has one.
   */
  recordWorkspaceObject?(object: import('../state/object-inventory.ts').InstallationWorkspaceObject): Promise<void>;
  reconcileFlueExistingInstance?(
    id: string,
    uid: string,
  ): Promise<import('./turn-job-types.ts').FlueDispatchEnvelopeV1>;
  recordFlueReceipt?(id: string, receipt: FlueDispatchReceiptV1): Promise<FlueDispatchReceiptV1>;
  recordFlueSettlement?(
    id: string,
    settlement: FlueSettlementCheckpointV1,
  ): Promise<FlueSettlementCheckpointV1>;
  matchFlueObservation?(
    instanceId: string,
    submissionId?: string,
  ): Promise<FlueObservationTarget | undefined>;
  /** A live test run's plan, binding the run to its first submission; none for another. */
  bindTestRunModelAccess?(instanceId: string, submissionId: string): Promise<{ runtimePlan: unknown } | undefined>;
  recordTurnAttempt?(id: string, attempts: number): Promise<void>;
  recordInteractionIntent?(id: string, intent: SlackInteractionIntent): Promise<void>;
  recordSlackInteractionProgress?(
    id: string,
    patch: SlackInteractionProgressPatch,
  ): Promise<void>;
  listPendingSlackInteractionCleanups?(): Promise<PendingTurnJob[]>;
  hasPendingSlackInteractionCleanup?(): Promise<boolean>;
  /** Returns the follow-ups that ended with the turn (SlackStateLogic.endTurn). */
  markTurnDelivered?(id: string): Promise<TurnEndedRow[]>;
  markTurnError?(id: string, deferred?: 'welcome'): Promise<void>;
  markTurnRecoveryRequired?(id: string, reason: string): Promise<void>;
  listTurnRecoveryRequired?(limit?: number): Promise<SlackTurnRecoveryItem[]>;
  retrySlackInstallationRecovery?(workspaceId: string): Promise<number>;
  resolveTurnRecoveryRequired?(id: string): Promise<boolean>;
  getRunPresentation?(runId: string): Promise<SlackRunPresentation | undefined>;
  listProposalApprovalTurns?(input: SlackProposalApprovalQuery): Promise<SlackProposalApprovalTurn[]>;
  latestAgentTurnMessageTs?(input: SlackLatestAgentTurnQuery): Promise<string | undefined>;
  typedSlackMessage?(input: SlackMessageQuery): Promise<SlackTypedMessage | undefined>;
  getLatestThreadSessionGeneration?(
    root: Pick<SlackPresentationRoot, 'workspaceId' | 'channelId' | 'threadTs'>,
  ): Promise<number | undefined>;
  transitionRunPresentation?(
    input: SlackPresentationTransitionInput,
  ): Promise<SlackPresentationTransitionResult>;
  reserveSlackAppend?(workspaceId: string): Promise<SlackAppendBooking>;
  slackAppendCooldownUntil?(workspaceId: string): Promise<number | undefined>;
  applySlackAppendCooldown?(
    workspaceId: string,
    retryAfterMs: number,
  ): Promise<{ cooldownUntil: number; budgetVersion: number }>;
  reserveSlackActivityStatus?(workspaceId: string): Promise<SlackAppendReservation>;
  applySlackActivityStatusCooldown?(
    workspaceId: string,
    retryAfterMs: number,
  ): Promise<{ cooldownUntil: number; budgetVersion: number }>;
  /** Books one Slack history read from the workspace's per-method budget. */
  reserveSlackRead?(workspaceId: string, method: SlackReadMethod): Promise<SlackAppendReservation>;
  applySlackReadCooldown?(
    workspaceId: string,
    method: SlackReadMethod,
    retryAfterMs: number,
  ): Promise<{ cooldownUntil: number; budgetVersion: number }>;
  listRunPresentationsForRepair?(limit?: number): Promise<SlackRunPresentation[]>;
  maintainRunPresentations?(
    limit?: number,
  ): Promise<{ finalizedPurged: number; expiredTombstoned: number }>;
  summarizeRunPresentations?(workspaceId: string): Promise<SlackPresentationSummary>;
  discardTurn?(id: string): Promise<boolean>;
  /** Durable interactive surfaces (see src/slack/ui/surface-store.ts). */
  executeUiSurface?(request: UiSurfaceRpcRequest): Promise<UiSurfaceRpcResponse>;
  /** Node backend only (closes the SQLite handle); absent on RPC proxies. */
  close?(): void;
}

// Orphan claims expire after Slack's redelivery horizon. Claims referenced by
// a nonterminal TurnJob or pending Slack cleanup are retained for that durable
// owner's full lifetime, including recovery-required rows beyond 30 days.
// Joined threads stay continuable for much longer, but not forever — expiring
// them bounds the table and matches how stale a weeks-old thread really is. A
// thread's config snapshot is bounded to the same horizon (see snapshot-store):
// past it, an implicit reply is no longer admitted, so the snapshot is dead.

/** How the Run of a turn that never ran settles. */
interface UnranRunEnding {
  terminalDisposition: 'cancelled' | 'superseded';
  safeFailureCode: string;
}

const STOPPED_RUN: UnranRunEnding = { terminalDisposition: 'cancelled', safeFailureCode: 'run_stopped' };
/** A follow-up an earlier turn answered. */
const FOLDED_RUN: UnranRunEnding = { terminalDisposition: 'superseded', safeFailureCode: 'run_folded' };

/**
 * Target-neutral claims + thread-registry logic over the StateDb
 * mini-interface: the single source of the tables, TTL purges, and the
 * INSERT OR IGNORE claim semantics. The Node backend runs it over
 * `node:sqlite`; the Cloudflare Durable Object runs the same class over
 * `ctx.storage.sql`. Methods are synchronous — both backends execute SQL
 * synchronously — and the async public interface wraps them.
 */
export class SlackStateLogic {
  private turnJobsAvailable = false;

  constructor(
    private readonly db: StateDb,
    private readonly now: () => number = Date.now,
  ) {
    if (!schemaInstallRequired(db)) return;
    // One statement per exec: DO SQLite rejects multi-statement strings.
    db.exec(
      'CREATE TABLE IF NOT EXISTS slack_claims (key TEXT PRIMARY KEY, claimed_at INTEGER NOT NULL)',
    );
    db.exec(
      'CREATE TABLE IF NOT EXISTS slack_threads (key TEXT PRIMARY KEY, started_at INTEGER NOT NULL)',
    );
    db.exec(
      'CREATE TABLE IF NOT EXISTS slack_active_work (key TEXT NOT NULL, generation TEXT NOT NULL, updated_at INTEGER NOT NULL, ttl_ms INTEGER, PRIMARY KEY (key, generation))',
    );
    // A marker without its own TTL keeps the ordinary ACTIVE_WORK_TTL_MS.
    addColumnIfMissing(db, 'slack_active_work', 'ttl_ms', 'INTEGER');
    db.exec('CREATE INDEX IF NOT EXISTS slack_claims_age_idx ON slack_claims(claimed_at)');
    db.exec('CREATE INDEX IF NOT EXISTS slack_threads_age_idx ON slack_threads(started_at)');
    db.exec(`CREATE INDEX IF NOT EXISTS slack_work_expiry_idx ON slack_active_work(updated_at + COALESCE(ttl_ms, ${ACTIVE_WORK_TTL_MS}))`);
  }

  claim(key: string): boolean {
    this.purgeExpired();
    const inserted = this.db.run(
      'INSERT OR IGNORE INTO slack_claims (key, claimed_at) VALUES (?, ?)',
      key,
      this.now(),
    );
    return inserted.changes === 1;
  }

  release(key: string): void {
    this.db.run('DELETE FROM slack_claims WHERE key = ?', key);
  }

  start(key: string): void {
    this.db.run('INSERT OR REPLACE INTO slack_threads (key, started_at) VALUES (?, ?)', key, this.now());
  }

  has(key: string): boolean {
    const row = this.db.get(
      'SELECT started_at FROM slack_threads WHERE key = ? AND started_at >= ?',
      key,
      this.now() - THREAD_TTL_MS,
    );
    return row !== undefined;
  }

  isActiveWork(key: string): boolean {
    const row = this.db.get(
      'SELECT updated_at FROM slack_active_work WHERE key = ? AND updated_at + COALESCE(ttl_ms, ?) >= ?',
      key,
      ACTIVE_WORK_TTL_MS,
      this.now(),
    );
    return row !== undefined;
  }

  setActiveWork(key: string, generation: string, active: boolean): void {
    if (!active) {
      this.db.run(
        'DELETE FROM slack_active_work WHERE key = ? AND generation = ?',
        key,
        generation,
      );
      return;
    }
    this.db.run(
      'INSERT OR REPLACE INTO slack_active_work (key, generation, updated_at) VALUES (?, ?, ?)',
      key,
      generation,
      this.now(),
    );
  }

  /**
   * The turn delegated a coding task: keep its marker for the whole coding
   * budget from now. Only an existing marker is extended, so a turn that
   * already finished never becomes active again.
   */
  markCodingActiveWork(key: string, generation: string): void {
    this.db.run(
      'UPDATE slack_active_work SET updated_at = ?, ttl_ms = ? WHERE key = ? AND generation = ?',
      this.now(),
      CODING_ACTIVE_WORK_TTL_MS,
      key,
      generation,
    );
  }

  /** Whether this turn's live marker records a delegated coding task (see above). */
  isCodingActiveWork(key: string, generation: string): boolean {
    return this.db.get(
      'SELECT 1 AS found FROM slack_active_work WHERE key = ? AND generation = ? AND ttl_ms = ? AND updated_at + ttl_ms >= ?',
      key,
      generation,
      CODING_ACTIVE_WORK_TTL_MS,
      this.now(),
    ) !== undefined;
  }

  admitCanonical(
    input: SlackCanonicalAdmissionInput,
    work: WorkStoreLogic,
    turnJobs?: TurnJobStoreLogic,
    presentations?: SlackRunPresentationStoreLogic,
    uiSurfaces?: UiSurfaceStoreLogic,
  ): SlackCanonicalAdmissionResult {
    refuseWebCoordinates(
      'The Slack admission', input.turnJob?.turn?.channelId, input.turnJob?.assignment?.channelId,
      input.presentation?.root?.channelId, input.threadKey, input.steering?.threadKey, input.midRun?.threadKey,
      input.evtKey, input.msgKey,
    );
    return this.db.transaction(() => this.admitCanonicalInTransaction(input, work, turnJobs, presentations, uiSurfaces));
  }

  /** The same admission inside the caller's open transaction, which a web conversation's admission holds. */
  admitCanonicalInTransaction(
    input: SlackCanonicalAdmissionInput,
    work: WorkStoreLogic,
    turnJobs?: TurnJobStoreLogic,
    presentations?: SlackRunPresentationStoreLogic,
    uiSurfaces?: UiSurfaceStoreLogic,
  ): SlackCanonicalAdmissionResult {
    {
      if (!this.claim(input.evtKey)) return { claimed: false };
      if (!this.claim(input.msgKey)) {
        this.release(input.evtKey);
        return { claimed: false };
      }
      const { turnJob } = input;
      if (input.uiSurfaceClaim) {
        const claim = uiSurfaces?.claim(input.uiSurfaceClaim, input.uiSurfaceClaim.namespace, input.turnJob?.turn.channelId);
        if (!claim?.claimed) {
          this.release(input.evtKey);
          this.release(input.msgKey);
          return { claimed: false };
        }
      }
      const ask = turnJob?.turn?.agentAsk;
      if (turnJob && ask && turnJobs) {
        // The Agent's earlier turn in this exchange (an ask, or its turn on the
        // person's message) has not started: it reads this message when it
        // runs, so it is not asked twice (one answer to both reports).
        // Decided before the limit, which a joined ask never counts against.
        if (turnJobs.hasQueuedExchangeTurn(turnJob, ask.originMessageTs)) {
          return { claimed: true, agentAskCoalesced: true };
        }
        if (input.agentAskLimit !== undefined &&
            turnJobs.countAgentAskTurns(turnJob, ask.originMessageTs) >= input.agentAskLimit) {
          return { claimed: true, agentAskLimitReached: true };
        }
      }
      if (input.steering && turnJobs) {
        const steered = turnJobs.steerInTransaction(input.steering);
        if (steered.outcome !== 'enqueue') return { claimed: true, steered };
      }
      // Whether the thread's run is in progress, read before this message's
      // own row exists (KTD9).
      const midRun = input.midRun && !input.steering && input.turnJob && turnJobs &&
          (input.turnJob.executionAuthority ?? 'legacy') === 'legacy'
        ? turnJobs.steerInTransaction({ kind: 'message', threadKey: input.midRun.threadKey })
        : undefined;
      const midRunReceipt = midRun?.outcome === 'enqueue' && midRun.undelivered
        ? input.midRun!.receipt
        : undefined;
      let receiptWritten = false;
      const admission = work.admitShadowRunInTransaction(input.admission);
      this.start(input.threadKey);
      if (input.turnJob && turnJobs) {
        const jobAuthority = input.turnJob.executionAuthority ?? 'legacy';
        if (
          input.turnJob.runId !== admission.run.id ||
          jobAuthority !== admission.run.executionAuthority
        ) {
          throw new Error('Turn job authority does not match its canonical Run.');
        }
        const enqueued = turnJobs.enqueueInTransaction(midRunReceipt
          ? { ...input.turnJob, midRunReceipt }
          : input.turnJob);
        receiptWritten = enqueued && midRunReceipt !== undefined &&
          turnJobs.getProgress(input.turnJob.id)?.slackInteraction?.acknowledgment?.reaction ===
            'seen_mid_run';
      }
      if (input.presentation) {
        if (!input.turnJob || !presentations) {
          throw new Error('Slack presentation requires its canonical TurnJob owner.');
        }
        presentations.createInTransaction({
          schemaVersion: 3,
          runId: admission.run.id,
          turnJobId: input.turnJob.id,
          bindingId: admission.binding.id,
          workBindingGeneration: admission.binding.generation,
          runFencingToken: admission.run.fencingToken,
          root: input.presentation.root,
          owner: input.presentation.owner,
          sessionGeneration: input.presentation.sessionGeneration,
          ...(input.presentation.currentActivity
            ? { currentActivity: input.presentation.currentActivity }
            : {}),
          ...(input.presentation.taskLabels
            ? { taskLabels: input.presentation.taskLabels }
            : {}),
        });
      }
      return { claimed: true, admission, ...(receiptWritten ? { midRunReceipt: true as const } : {}) };
    }
  }

  /**
   * A person's edit of a message whose turn is queued or running, in one
   * transaction: decide it against the message's stored versions
   * (decideEdit), then claim it, give it a Run and a presentation copied
   * from its message's, and queue its row. It writes only its own row and
   * claims, so it shares no write with a fold. A redelivery of an admitted
   * edit, through any app, reports that row while it is undelivered.
   */
  admitEdit(
    edit: SlackMessageEdit,
    work: WorkStoreLogic,
    turnJobs: TurnJobStoreLogic,
    presentations: SlackRunPresentationStoreLogic,
  ): SlackEditAdmission {
    refuseWebConversation(edit.channelId, 'A Slack edit');
    return this.db.transaction((): SlackEditAdmission => {
      const id = editTurnJobId(edit.channelId, edit.messageTs, edit.editedTs);
      const refused = (reason: SlackEditRefusal): SlackEditAdmission => {
        const view = turnJobs.runnerView(id);
        return view.status === 'pending' && view.job
          ? { outcome: 'already_admitted', job: view.job }
          : { outcome: 'refused', reason };
      };
      const decision = decideEdit(turnJobs.editVersions(edit.channelId, edit.messageTs), edit);
      if (decision.kind === 'refuse') return refused(decision.reason);
      const { job } = decision;
      if (!this.claim(job.evtKey)) return refused('stale');
      if (!this.claim(job.msgKey)) {
        this.release(job.evtKey);
        return refused('stale');
      }
      const runId = decision.laneRunId === undefined
        ? undefined
        : this.admitEditRun(job, {
            runId: decision.laneRunId,
            sessionGeneration: slackSessionGenerationFromTimestamp(edit.editedTs),
          }, work, presentations);
      const admitted: TurnJob = { ...job, ...(runId ? { runId } : {}) };
      turnJobs.enqueueInTransaction(admitted);
      return { outcome: 'admitted', job: admitted };
    });
  }

  /**
   * The edit's own Run and presentation, in its message's binding and with
   * its message's root and sender, so a reply it posts on its own comes from
   * the same sender and is metered like any turn. Undefined when the
   * message's Run is gone.
   */
  private admitEditRun(
    job: Omit<TurnJob, 'runId'>,
    lane: { runId: string; sessionGeneration: number },
    work: WorkStoreLogic,
    presentations: SlackRunPresentationStoreLogic,
  ): string | undefined {
    const run = work.getRun(lane.runId as RunId);
    const binding = run ? work.getBinding(run.bindingId) : undefined;
    if (!binding || binding.sourceVisibility === 'unknown') return undefined;
    const admission = work.admitShadowRunInTransaction(prepareSlackShadowAdmission({
      turn: job.turn,
      assignment: job.assignment,
      sourceVisibility: binding.sourceVisibility,
      admittedAt: this.now(),
      executionAuthority: 'legacy',
    }));
    const original = presentations.get(lane.runId);
    if (original?.schemaVersion === 3) {
      const intent = job.turn.interactionIntent;
      presentations.createInTransaction({
        schemaVersion: 3,
        runId: admission.run.id,
        turnJobId: job.id,
        bindingId: admission.binding.id,
        workBindingGeneration: admission.binding.generation,
        runFencingToken: admission.run.fencingToken,
        root: original.root,
        owner: original.owner,
        sessionGeneration: lane.sessionGeneration,
        ...(intent?.disposition === 'work' ? { taskLabels: intent.checklist } : {}),
      });
    }
    return admission.run.id;
  }

  /**
   * The stopped ending's drop (or, on a completion race, release) of the rows
   * a stop holds (TurnJobStoreLogic.finishStop), then the canonical records
   * of the turns it dropped, which will never run: each Run settles
   * `cancelled` and each admitted presentation closes with no Slack effect. A
   * stopped head with no Flue receipt settles its Run too, since its stopped
   * ending opens no Work lifecycle: from admission, or from the input and
   * execution an earlier attempt prepared before the stop refused its
   * dispatch (or before it lost its receipt). A dispatched head's own
   * lifecycle settles its Run with the note. The head's presentation carries
   * the stop note. Released rows keep theirs and run later as ordinary
   * turns. The records settle after the drop commits, one at a time and best
   * effort, so bookkeeping never undoes a stop; a repeated ending returns the
   * same rows and settles whatever is left.
   */
  finishTurnStop(
    headId: string,
    outcome: 'dropped' | 'released',
    turnJobs: TurnJobStoreLogic,
    work: WorkStoreLogic,
    presentations: SlackRunPresentationStoreLogic,
  ): TurnStopFinish | undefined {
    const finished = turnJobs.finishStop(headId, outcome);
    if (finished?.outcome !== 'dropped') return finished;
    const head = turnJobs.runnerView(headId).job;
    if (head?.runId && !head.dispatchReceipt) this.settleUnranRun(work, head.runId, STOPPED_RUN, true);
    this.closeUnranRows(finished.rows, STOPPED_RUN, work, presentations);
    return finished;
  }

  /**
   * A delivered turn (TurnJobStoreLogic.markDelivered), then the records of
   * the follow-ups that ended with it, which never run: each Run settles
   * `superseded` and each admitted presentation closes with no Slack effect,
   * as the stopped ending closes the rows it drops. A repeat settles
   * whatever is left. Returns those follow-ups, whose receipts the executor
   * removes with the reply.
   */
  endTurn(
    headId: string,
    turnJobs: TurnJobStoreLogic,
    work: WorkStoreLogic,
    presentations: SlackRunPresentationStoreLogic,
  ): TurnEndedRow[] {
    const settled = turnJobs.markDelivered(headId);
    this.settleUnstartedWorkspaceHead(headId, turnJobs, work);
    this.closeUnranRows(settled, FOLDED_RUN, work, presentations);
    return settled;
  }

  // A changed workspace connection can produce a final notice without
  // preparing input. The notice belongs to the TurnJob. Do not invent an
  // execution or a model delivery for the Run that never started.
  private settleUnstartedWorkspaceHead(id: string, turnJobs: TurnJobStoreLogic, work: WorkStoreLogic): void {
    try {
      const head = turnJobs.deliveredWorkspaceHead(id);
      if (!head) return;
      const run = work.getRun(head.runId as RunId);
      if (!run || run.executionAuthority !== 'legacy' || run.kind !== 'interactive' ||
          (run.status !== 'admitted' && run.status !== 'queued') || run.leaseOwner !== null ||
          run.preparedInputRef !== null || work.latestRunExecution(run.id)) return;
      const binding = work.getBinding(run.bindingId);
      if (!binding || binding.adapterKind !== 'slack' || binding.sourceVisibility === 'unknown') return;
      const original = prepareSlackShadowAdmission({
        turn: head.turn, assignment: head.assignment, sourceVisibility: binding.sourceVisibility, admittedAt: run.createdAt,
      });
      if (original.run.id !== run.id || original.binding.id !== run.bindingId || original.work.id !== run.workId ||
          original.run.actorRef !== run.actorRef || original.run.triggerRef !== run.triggerRef) return;
      work.settleUnstartedRun({
        runId: run.id, terminalDisposition: 'skipped', safeFailureCode: 'workspace_turn_not_started', settledAt: this.now(),
      });
    } catch {
      // A bookkeeping failure must never reopen the posted notice.
      console.warn('[chickpea] a delivered workspace turn could not confirm its Run ending');
    }
  }

  /**
   * Rows that ended without a turn of their own: their Runs settle and their
   * presentations close, one at a time and best effort, after the rows
   * themselves ended, so bookkeeping never undoes that ending.
   */
  private closeUnranRows(
    rows: readonly TurnEndedRow[],
    ending: UnranRunEnding,
    work: WorkStoreLogic,
    presentations: SlackRunPresentationStoreLogic,
  ): void {
    for (const row of rows) {
      if (!row.runId) continue;
      this.settleUnranRun(work, row.runId, ending);
      try {
        presentations.settleUnstarted(row.runId);
      } catch {
        console.warn('[chickpea] a turn that never ran kept an admitted presentation');
      }
    }
  }

  private settleUnranRun(work: WorkStoreLogic, runId: string, ending: UnranRunEnding, prepared = false): void {
    try {
      const run = work.getRun(runId as RunId);
      const settlement = { runId: runId as RunId, ...ending, settledAt: this.now() };
      if (run?.status === 'admitted' || run?.status === 'queued') {
        work.settleUnstartedRun(settlement);
      } else if (prepared && (run?.status === 'input_ready' || run?.status === 'executing')) {
        work.settleInterruptedRun(settlement);
      }
    } catch {
      console.warn('[chickpea] a turn that never ran kept an unsettled Run');
    }
  }

  private purgeExpired(): void {
    // Keep all three claims while delivery or cleanup is owed. Unary + removes
    // column affinity for the expression index. Both operands are already text.
    this.turnJobsAvailable ||= this.db.all('PRAGMA table_info(turn_jobs)').length > 0;
    if (this.turnJobsAvailable) {
      this.db.run(
        `DELETE FROM slack_claims
         WHERE claimed_at < ?
           AND NOT EXISTS (
             SELECT 1 FROM turn_jobs
             WHERE (
               turn_jobs.evt_key = slack_claims.key OR
               turn_jobs.msg_key = slack_claims.key OR
               'decision:' || turn_jobs.msg_key = +slack_claims.key
             )
             AND (
               turn_jobs.delivered = 0 OR
               turn_jobs.progress_json LIKE '%"cleanup":"pending"%'
             )
           )`,
        this.now() - CLAIM_TTL_MS,
      );
    } else {
      this.db.run(
        'DELETE FROM slack_claims WHERE claimed_at < ?',
        this.now() - CLAIM_TTL_MS,
      );
    }
    this.db.run('DELETE FROM slack_threads WHERE started_at < ?', this.now() - THREAD_TTL_MS);
    this.db.run(
      `DELETE FROM slack_active_work WHERE updated_at + COALESCE(ttl_ms, ${ACTIVE_WORK_TTL_MS}) < ?`,
      this.now(),
    );
  }
}

/**
 * SQLite-backed claims + thread registry so dedupe and joined-thread admission
 * survive a process restart — the durability class `db.node.ts` already gives the
 * agent transcript. Lives in its OWN database file (not the Flue transcript
 * DB) so the app never contends with the runtime's connection. `:memory:`
 * yields a per-process store with the exact pre-durability semantics — the
 * parity suite and offline harnesses rely on that isolation.
 */
export interface SqliteSlackStateStore extends SlackStateStore {
  gatewayInboxStore(): SqliteGatewayInboxStore;
  close(): void;
}

export class SqliteSlackStateStore {
  private readonly db: NodeStateDb;
  private readonly gatewayInbox: SqliteGatewayInboxStore;
  private readonly turnJobRows: TurnJobStoreLogic;

  constructor(path: string, now: () => number = Date.now, options: { webConversationLevel?: number } = {}) {
    this.db = openStateDb(path);
    const slack = new SlackStateLogic(this.db, now);
    const turnJobs = new TurnJobStoreLogic(this.db, now);
    this.turnJobRows = turnJobs;
    const presentations = new SlackRunPresentationStoreLogic(this.db, now);
    const uiSurfaces = new UiSurfaceStoreLogic(this.db, now);
    const work = new WorkStoreLogic(this.db, { now });
    this.gatewayInbox = new SqliteGatewayInboxStore(this.db);
    // Web conversations over this connection, so their admission is one transaction with the turn's.
    let webChat: Promise<WebChatStoreLogic> | undefined;
    const facade: SlackStateStore = localSlackStateStore({
      slack, work, turnJobs, presentations, uiSurfaces,
      webChat: () => webChat ??= import('../web-chat/store.ts')
        .then(({ WebChatStoreLogic }) => new WebChatStoreLogic(this.db, now, options.webConversationLevel)),
    });
    Object.assign(this, facade);
  }

  close(): void {
    this.db.close();
  }

  gatewayInboxStore(): SqliteGatewayInboxStore {
    return this.gatewayInbox;
  }

  /** Synchronous: an agent render on Node reads its staged turn input here. */
  readTurnInputJson(turnJobId: string): string | undefined {
    return this.turnJobRows.readTurnInputJson(turnJobId);
  }
}
