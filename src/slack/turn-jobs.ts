import { queueFunding } from './turn-payer.ts';
import { hasTurnPayers, storedPayer, permitsPlan, permitsContributor, type TurnPayer } from './turn-payer.ts';
import { parseFrontDeskHandoff } from './front-desk-tool.ts';
import { RUN_RECEIPT_KEY_PREFIXES } from './run-receipt-keys.ts';
import { parseSlackMemoryUpdate } from './memory-update-terminal.ts';
import type {
  SlackInteractionProgressPatch,
  TurnProgress,
  TurnPullRequestProgress,
} from '../config/state-rpc.ts';
import {
  deriveRuntimePlanInstanceId,
  deriveSlackTurnInstanceId,
  isRuntimePlanInstanceId,
  parseRuntimePlanV2,
  runtimePlanInstanceIdMatches,
  runtimePlanUsesPersonalAccess,
  type AdmittedRuntimePlanData,
  type RuntimePlanV2,
} from '../agents/runtime-plan.ts';
import { parseSlackTurnInput } from '../agents/turn-input.ts';
import type {
  FlueDispatchEnvelopeV1,
  FlueDispatchReceiptV1,
  FlueObservationTarget,
  FlueSettlementCheckpointV1,
  FlueTurnObservationV1,
  FrozenRuntimePlanDecision,
  SlackAgentBinding,
  SlackAgentBindingExpectation,
  SlackThreadContinuation,
  TurnEndedRow,
  TurnFoldClaim,
  TurnFoldMemberRecordV1,
  TurnFoldRequest,
  TurnJob,
  TurnPreviousStop,
  TurnReadReceipt,
  TurnRunRoute,
  TurnSteeringDecision,
  TurnSteeringRequest,
  TurnStopFinish,
  TurnStopHeadRecordV1,
  TurnStopMemberRecordV1,
  TurnStopNotice,
  TurnStopRecordV1,
  TurnStopResult,
} from './turn-job-types.ts';
import { parseSlackTablePresentations } from './table-presentation.ts';
import { parseCodingWorkerUsage } from './coding-worker-run.ts';
import { parseSlackArtifactReceipts } from './artifact-receipts.ts';
import { parseSlackAgentCreationTerminalIntents } from './agent-creation-terminal.ts';
import { personRequestText, personRequestTextSource } from './agent-asks.ts';
import type { ResolvedAssignment } from '../config/types.ts';
import { isDailyLimitScope, type DailyLimitAdmission } from '../config/platform-funding.ts';
import { schemaInstallRequired, type StateDb } from '../state/state-db.ts';
import type { InstallationObjectRecorder } from '../state/object-inventory.ts';
import type { SlackThreadAgentTarget } from './flue-dispatch.ts';
import type { SlackRuntimeDrainCounts } from '../config/state-rpc.ts';
import type { SlackTurnRecoveryItem } from '../config/state-rpc.ts';
import type { RunExecutionAuthority } from '../work/types.ts';
import { CLAIM_TTL_MS } from './state-limits.ts';
import { validSlackTs, type NormalizedSlackTurn } from './types.ts';
import type { UsagePersistenceEvent } from '../usage/runtime-recorder.ts';
import type { SlackInteractionIntent } from './interaction-intent.ts';
import type { SlackRunSpeaker } from './installation-execution.ts';
import type { SlackSpeaker } from './speaker.ts';
import { webConversationIsDmShaped } from './conversation-kind.ts';
import { isWebConversationId, namesWebConversation, refuseWebCoordinates, webConversationIdSql } from './web-conversation-id.ts';
import { webTurnAwaitsSupport } from './web-conversation-support.ts';
import { conversationThreadTs, slackAgentThreadKey, slackConversationKind } from './thread-key.ts';
import { runtimePlanGuestSandboxKey } from '../sandbox/thread-key.ts';
import {
  MAX_THREAD_IMAGES_ATTRIBUTE_CHARS,
  parseThreadImageRecords,
  serializeThreadImageRecords,
  type ThreadImageRecord,
} from './thread-images.ts';
import { parseThreadFileIds, serializeThreadFileIds } from './thread-files.ts';
import { parseAttachmentFileIds } from './attachment-file-ids.ts';
import { parseAdmittedSlackListIds, serializeAdmittedSlackListIds } from './lists/admission.ts';
import { renderSlackMarkdownActionLink, slackActionLink } from './message-format.ts';
import { parseTurnEnvelope, type TurnEnvelopeV1 } from '../agents/turn-envelope.ts';
import { emitTurnFold } from '../observability/runtime-latency.ts';
import {
  foldableTurn,
  foldedInformationOnly,
  foldedRequestText,
  MAX_FOLD_CYCLES,
  MAX_FOLDED_MESSAGES,
  MAX_FOLDED_TEXT_CHARS,
  MAX_TURN_FOLD_CYCLES,
  readFoldClaim,
  type ClaimedFoldRow,
} from './follow-ups.ts';
import {
  EDIT_TURN_JOB_ID_SQL,
  editTurnJobIdRange,
  isEditTurn,
  isEditTurnJobId,
  type MessageVersionRow,
} from './edits.ts';
import { slackTimestampUnits, turnRequestTs } from './thread-context.ts';
import { isRequesterTextSource, type RequesterTextSource } from './requester-text-source.ts';

/**
 * Durable queue of Slack turns for the Cloudflare turn-relay (see state-rpc.ts
 * TurnJob for why the relay exists). The events handler enqueues a job and arms
 * the state DO's alarm; the alarm drains pending jobs and runs each turn with
 * the DO's 15-minute wall-time budget instead of the events invocation's ~30s
 * `waitUntil` horizon.
 *
 * This is target-neutral StateDb logic (like the claim/snapshot/settings logic):
 * Cloudflare drains it from the state Durable Object alarm, while Node drains
 * the same durable rows from its independent SQLite-backed relay.
 *
 * Delivery guarantees:
 *   - Idempotent enqueue (INSERT OR IGNORE on the message claim key), so the
 *     app_mention + message fan-out for one mention enqueues at most once.
 *   - A `delivered` tombstone excludes a completed job from any later alarm
 *     scan (`WHERE delivered = 0`), the guard against a redundant re-delivery.
 *   - Never-dispatched failures retain the bounded legacy retry policy.
 *     Dispatched rows reattach through their immutable Flue checkpoints.
 *   - Only terminal rows with no pending Slack cleanup age out. Stuck
 *     nonterminal rows become visible recovery work after 30 days.
 */

/** Attempts (inclusive) the alarm makes to deliver a turn before giving up. */
export const MAX_TURN_ATTEMPTS = 2;
/** Dispatched turns may reattach more often, but never hot-loop indefinitely. */
export const MAX_POST_DISPATCH_ATTEMPTS = 8;
export const MAX_TURN_DRAIN_BATCH = 16;

/**
 * A row a stop holds, or a stopped row that never dispatched, is looked at
 * again this often: the stopped ending drops or releases it within seconds.
 */
export const TURN_STOP_HOLD_RETRY_MS = 5_000;
/** Stop notices are retried after 1 s, doubling to every 30 s, until acknowledged. */
const STOP_NOTICE_RETRY_MS = 1_000;
const STOP_NOTICE_RETRY_MAX_MS = 30_000;
const STOP_NOTICE_BATCH = 16;

const TURN_JOB_STOP_REFUSAL_MESSAGE = 'TurnJob dispatch refused: its run was stopped.';

/**
 * Dispatch preparation refused a stopped row or a row a stop holds. Over the
 * state store's RPC it arrives as a plain Error with this fixed, content-free
 * message (see isTurnJobStopRefusal).
 */
export class TurnJobStopRefusal extends Error {
  constructor() {
    super(TURN_JOB_STOP_REFUSAL_MESSAGE);
    this.name = 'TurnJobStopRefusal';
  }
}

export function isTurnJobStopRefusal(error: unknown): boolean {
  return error instanceof TurnJobStopRefusal ||
    (error instanceof Error && error.message === TURN_JOB_STOP_REFUSAL_MESSAGE);
}

/**
 * The Slack conversation a stop or check-in addresses (`turn_jobs.thread_key`):
 * the runner's thread key without its owner incarnation, so a handoff mid-run
 * does not hide the running turn, and a legacy installation's DM session key.
 */
export function turnStopThreadKey(
  turn: Pick<NormalizedSlackTurn, 'workspaceId' | 'channelId' | 'threadTs' | 'sessionThreadTs'>,
  assignment: Pick<ResolvedAssignment, 'runtimeContract'>,
): string {
  return `${turn.workspaceId}:${turn.channelId}:${conversationThreadTs(turn, assignment.runtimeContract)}`;
}

/**
 * What a row's stop and fold records allow now. `hold`: it waits, and never
 * runs, for the stopped ending or for the end of the run that took it as a
 * follow-up. `stopped_before_dispatch`: a stopped row with no Flue receipt,
 * which must never dispatch. `stopped`: a dispatched stopped row, which
 * reattaches to read its aborted settlement. `run`: an ordinary turn.
 */
export function turnJobGate(
  job: Pick<PendingTurnJob, 'stop' | 'fold' | 'dispatchReceipt'>,
): 'run' | 'hold' | 'stopped_before_dispatch' | 'stopped' {
  if (job.stop?.role === 'held') return 'hold';
  if (job.stop?.role === 'stopped') return job.dispatchReceipt ? 'stopped' : 'stopped_before_dispatch';
  return holdsFold(job.fold) ? 'hold' : 'run';
}

/** A fold record that holds its row while the head's run is open. */
function holdsFold(record: TurnFoldMemberRecordV1 | undefined): boolean {
  return record?.role === 'absorbed' || record?.role === 'informed';
}

/** The turn row an OAuth continuation resumes as (idempotent per continuation). */
/** What the Agent reads once a person finished the authorization its task waited on. */
export const OAUTH_RESUME_TEXT =
  'Personal connection authorization is complete. Continue the interrupted request now without repeating any action already completed.';

export function oauthResumeTurnJobId(continuationId: string): string {
  return `oauthresume:${continuationId}`;
}

// Terminal rows need only outlive Slack's redelivery horizon. Nonterminal rows
// and their claims are retained until explicitly resolved and terminalized.
export const TURN_JOB_TTL_MS = CLAIM_TTL_MS;

const SLACK_AGENT_BINDING_TTL_MS = 30 * 24 * 60 * 60 * 1_000;
const TURN_JOB_RECOVERY_BACKSTOP_MS = SLACK_AGENT_BINDING_TTL_MS;

// Recovery reasons are operator telemetry, so keep this roster closed. Callers
// may supply a bounded string through an RPC, but logs must never echo an
// unreviewed value that could contain request or tenant data.
const LOGGABLE_TURN_RECOVERY_REASONS = new Set([
  'flue_binding_reconciliation_required',
  'flue_dispatch_payload_conflict',
  'flue_dispatch_reconciliation_required',
  'flue_existing_instance_reconciliation_conflict',
  'flue_expected_instance_missing',
  'flue_receipt_conflict',
  'flue_settlement_conflict',
  'flue_unexpected_existing_instance',
  'operator_cancelled',
  'post_dispatch_attempts_exhausted',
  'post_dispatch_redrive_required',
  'slack_file_fallback_unavailable',
  'slack_installation_unavailable',
  'slack_presentation_effect_unresolved',
  'stored_turn_unreadable',
]);

/** A pending job the alarm should run, decoded from its row. */
export interface PendingTurnJob {
  id: string;
  evtKey: string;
  msgKey: string;
  turn: NormalizedSlackTurn;
  assignment: ResolvedAssignment;
  runId?: string;
  executionAuthority: RunExecutionAuthority;
  /** Deliveries already attempted (0 before the alarm has ever run it). */
  attempts: number;
  earlyEngine?: import('../config/engine-authority.ts').StoredStart;
  progress: TurnProgress;
  runtimePlan?: RuntimePlanV2;
  agentInstanceId?: string;
  dispatchEnvelope?: FlueDispatchEnvelopeV1;
  dispatchReceipt?: FlueDispatchReceiptV1;
  flueSettlement?: FlueSettlementCheckpointV1;
  dispatchStartedAt?: number;
  recoveryReason?: string;
  /** Durable admission time; the turn latency log measures from here. */
  enqueuedAt?: number;
  /**
   * When the event reached this deployment: the gateway inbox acceptance time
   * for a gateway delivery, otherwise the admission time. Null on older rows.
   */
  receivedAt?: number;
  /** Present only when a per-thread runner owns the row (see TurnJobExecutor). */
  executor?: 'runner';
  /** The runner has not yet confirmed admitting this row. */
  handoff?: true;
  /**
   * The row's stop record (see turnJobGate). A hold whose stop no longer
   * holds anything (its head settled, an older release delivered it) reads
   * as released.
   */
  stop?: TurnStopRecordV1;
  /**
   * The row's fold record (see turnJobGate): `absorbed` or `informed` while
   * the open run of its head holds it, read as `released` once that head
   * ended without settling it.
   */
  fold?: TurnFoldMemberRecordV1;
  /**
   * The thread's previous run was stopped (see previousThreadStop). Read only
   * for a row whose dispatch has not started, the one prompt it can reach.
   */
  previousStop?: TurnPreviousStop;
}

/**
 * Which Cloudflare component executes a pending row: the shared state
 * store's alarm, or the thread's SlackThreadRunner once dispatched there.
 * Rows are admitted as `alarm`; only the alarm's dispatch changes it. In the
 * `executor` column a runner row is `handoff` until its runner confirms the
 * admission, then `runner`.
 */
export type TurnJobExecutor = 'alarm' | 'runner';

/** A turn row as its runner reads it before (re)attaching. */
export interface RunnerTurnJobView {
  status: 'pending' | 'done' | 'error' | 'recovery_required' | 'missing';
  executor?: TurnJobExecutor;
  /** The decoded row with its durable checkpoints, while it is pending. */
  job?: PendingTurnJob;
  /** Delivered, with Slack interaction cleanup still to do (`job` is then set). */
  cleanupPending?: boolean;
}

export interface SlackProposalApprovalQuery {
  proposalId: string;
  workspaceId: string;
  channelId: string;
  threadTs: string;
  requesterUserId: string;
  requesterMembershipId: string;
  actingAgentId: string;
}

/** One Agent's conversation: a Channel thread, or a whole DM or group DM when `threadTs` is absent. */
export interface SlackLatestAgentTurnQuery {
  workspaceId: string;
  channelId: string;
  threadTs?: string;
  agentId: string;
}

/** One Slack message, by its conversation and timestamp. */
export interface SlackMessageQuery {
  workspaceId: string;
  channelId: string;
  messageTs: string;
}

/** What a person typed in one Slack message, as the host admitted it. */
export interface SlackTypedMessage {
  /** The Slack user who typed it. */
  userId: string;
  text: string;
}

/** Content-free retained approval coordinates, including completed turns. */
export interface SlackProposalApprovalTurn extends SlackProposalApprovalQuery {
  turnJobId: string;
  runId: string | null;
  messageTs: string;
  status: string;
  delivered: boolean;
}

interface TurnJobRow {
  id: string;
  evt_key: string;
  msg_key: string;
  turn_json: string;
  assignment_json: string;
  run_id?: string | null;
  execution_authority: RunExecutionAuthority;
  attempts: number;
  early_engine_json?: string | null;
  progress_json: string;
  runtime_plan_json?: string | null;
  agent_instance_id?: string | null;
  dispatch_envelope_json?: string | null;
  dispatch_receipt_json?: string | null;
  flue_settlement_json?: string | null;
  dispatch_started_at?: number | null;
  submission_id?: string | null;
  observation_json?: string | null;
  recovery_reason?: string | null;
  enqueued_at?: number | null;
  received_at?: number | null;
  executor?: string | null;
  stop_json?: string | null;
  fold_json?: string | null;
}

const TURN_JOB_SELECT_COLUMNS = `id, evt_key, msg_key, turn_json, assignment_json, run_id,
  execution_authority, attempts, progress_json, runtime_plan_json,
  agent_instance_id, dispatch_envelope_json, early_engine_json,
  dispatch_receipt_json, flue_settlement_json, dispatch_started_at,
  submission_id, observation_json, recovery_reason, enqueued_at, received_at, executor,
  stop_json, fold_json`;

const PENDING_ROW = "delivered = 0 AND status != 'recovery_required'";
/** turnRequestTs over `turn_json`: an edit row's save time, else its message's ts. */
const TURN_REQUEST_TS =
  "COALESCE(json_extract(turn_json, '$.edit.editedTs'), json_extract(turn_json, '$.messageTs'))";
/**
 * Turns a host's operator parked after restoring an installation
 * (`cancelPendingWork`). Neither run nor delivered again, they are left out
 * of everything an installation's Owner reads (the recovery list and the
 * runtime drain counts): the reason is the operator's, and the operator's
 * record is the host function's result. Once settled, one is purged like a
 * delivered turn (`purgeExpired`). Only that host function writes the
 * reason, and it refuses on standalone.
 */
const OPERATOR_CANCELLED = 'operator_cancelled';
const NOT_OPERATOR_CANCELLED = `recovery_reason IS NOT '${OPERATOR_CANCELLED}'`;

/** One undelivered row of a thread, as a stop or check-in weighs it. */
/** How long a receipt note nothing released outlives its making (noteReceipt). */
const RECEIPT_NOTE_TTL_MS = 60_000;

const SPEAKER_COLUMNS = `json_extract(turn_json, '$.speaker.kind') AS speaker_kind,
  json_extract(turn_json, '$.speaker.botUserId') AS speaker_bot`;

interface StopThreadRow {
  id: string;
  messageTs?: string;
  stop?: TurnStopRecordV1;
  dispatched: boolean;
  /** The Agent app bot the row's run speaks as, when its stored speaker is one. */
  ownBotUserId?: string;
  enqueuedAt: number;
  order: number;
}

export function engineBounds(dispatchStartedAt: number) {
  // One state clock lets the runner stage in parallel with authorization.
  return { attachBy: dispatchStartedAt + 10_000, expiresAt: dispatchStartedAt + 600_000 };
}

export class TurnJobStoreLogic {
  /** Receipt times of deliveries being turned into jobs, by event ID, with when each was noted. */
  private readonly receiptTimes = new Map<string, { receivedAt: number; notedAt: number }>();

  constructor(
    private readonly db: StateDb,
    private readonly now: () => number = Date.now,
    /**
     * Where a store serving one installation of many records the objects its
     * turns address (state/object-inventory.ts): a thread's runner when the
     * turn is enqueued, its Flue instance when the plan is frozen.
     */
    private readonly objects?: InstallationObjectRecorder,
  ) {
    if (!schemaInstallRequired(db)) return;
    db.exec(
      `CREATE TABLE IF NOT EXISTS turn_jobs (
        id TEXT PRIMARY KEY,
        evt_key TEXT NOT NULL,
        msg_key TEXT NOT NULL,
        turn_json TEXT NOT NULL,
        assignment_json TEXT NOT NULL,
        run_id TEXT,
        execution_authority TEXT NOT NULL DEFAULT 'legacy',
        attempts INTEGER NOT NULL DEFAULT 0,
        delivered INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'pending',
        progress_json TEXT NOT NULL DEFAULT '{}',
        runtime_plan_json TEXT,
        agent_instance_id TEXT,
        dispatch_envelope_json TEXT,
        turn_envelope_json TEXT,
        dispatch_receipt_json TEXT,
        flue_settlement_json TEXT,
        dispatch_started_at INTEGER,
        submission_id TEXT,
        observation_json TEXT,
        recovery_reason TEXT,
        enqueued_at INTEGER NOT NULL,
        received_at INTEGER,
        executor TEXT NOT NULL DEFAULT 'alarm',
        thread_key TEXT,
        message_ts TEXT,
        stop_json TEXT,
        stop_notice_at INTEGER,
        stop_notice_attempts INTEGER NOT NULL DEFAULT 0,
        fold_json TEXT
      )`,
    );
    const columns = db.all('PRAGMA table_info(turn_jobs)');
    if (!columns.some((column) => column.name === 'progress_json')) {
      db.exec("ALTER TABLE turn_jobs ADD COLUMN progress_json TEXT NOT NULL DEFAULT '{}'");
    }
    if (!columns.some((column) => column.name === 'run_id')) {
      db.exec('ALTER TABLE turn_jobs ADD COLUMN run_id TEXT');
    }
    if (!columns.some((column) => column.name === 'execution_authority')) {
      db.exec("ALTER TABLE turn_jobs ADD COLUMN execution_authority TEXT NOT NULL DEFAULT 'legacy'");
    }
    if (!columns.some((column) => column.name === 'runtime_plan_json')) {
      db.exec('ALTER TABLE turn_jobs ADD COLUMN runtime_plan_json TEXT');
    }
    if (!columns.some((column) => column.name === 'agent_instance_id')) {
      db.exec('ALTER TABLE turn_jobs ADD COLUMN agent_instance_id TEXT');
    }
    if (!columns.some(column => column.name === 'early_engine_json')) {
      db.exec('ALTER TABLE turn_jobs ADD COLUMN early_engine_json TEXT');
    }
    if (!columns.some((column) => column.name === 'dispatch_envelope_json')) {
      db.exec('ALTER TABLE turn_jobs ADD COLUMN dispatch_envelope_json TEXT');
    }
    if (!columns.some((column) => column.name === 'turn_envelope_json')) {
      db.exec('ALTER TABLE turn_jobs ADD COLUMN turn_envelope_json TEXT');
    }
    if (!columns.some((column) => column.name === 'dispatch_receipt_json')) {
      db.exec('ALTER TABLE turn_jobs ADD COLUMN dispatch_receipt_json TEXT');
    }
    if (!columns.some((column) => column.name === 'flue_settlement_json')) {
      db.exec('ALTER TABLE turn_jobs ADD COLUMN flue_settlement_json TEXT');
    }
    if (!columns.some((column) => column.name === 'dispatch_started_at')) {
      db.exec('ALTER TABLE turn_jobs ADD COLUMN dispatch_started_at INTEGER');
    }
    if (!columns.some((column) => column.name === 'submission_id')) {
      db.exec('ALTER TABLE turn_jobs ADD COLUMN submission_id TEXT');
    }
    if (!columns.some((column) => column.name === 'observation_json')) {
      db.exec('ALTER TABLE turn_jobs ADD COLUMN observation_json TEXT');
    }
    if (!columns.some((column) => column.name === 'recovery_reason')) {
      db.exec('ALTER TABLE turn_jobs ADD COLUMN recovery_reason TEXT');
    }
    if (!columns.some((column) => column.name === 'received_at')) {
      db.exec('ALTER TABLE turn_jobs ADD COLUMN received_at INTEGER');
    }
    if (!columns.some((column) => column.name === 'executor')) {
      db.exec("ALTER TABLE turn_jobs ADD COLUMN executor TEXT NOT NULL DEFAULT 'alarm'");
    }
    // Stop records (KTD2). A thread's rows could only be found by decoding
    // every pending row's JSON; the conversation key and message timestamp
    // are now written at enqueue, and undelivered rows are backfilled here.
    // A row an older release writes later has none: stop lookups decode and
    // key those few (see threadRows).
    let threadColumnsAdded = false;
    if (!columns.some((column) => column.name === 'thread_key')) {
      db.exec('ALTER TABLE turn_jobs ADD COLUMN thread_key TEXT');
      threadColumnsAdded = true;
    }
    if (!columns.some((column) => column.name === 'message_ts')) {
      db.exec('ALTER TABLE turn_jobs ADD COLUMN message_ts TEXT');
      threadColumnsAdded = true;
    }
    if (!columns.some((column) => column.name === 'stop_json')) {
      db.exec('ALTER TABLE turn_jobs ADD COLUMN stop_json TEXT');
    }
    if (!columns.some((column) => column.name === 'stop_notice_at')) {
      db.exec('ALTER TABLE turn_jobs ADD COLUMN stop_notice_at INTEGER');
    }
    if (!columns.some((column) => column.name === 'stop_notice_attempts')) {
      db.exec('ALTER TABLE turn_jobs ADD COLUMN stop_notice_attempts INTEGER NOT NULL DEFAULT 0');
    }
    if (!columns.some((column) => column.name === 'fold_json')) {
      db.exec('ALTER TABLE turn_jobs ADD COLUMN fold_json TEXT');
    }
    if (threadColumnsAdded) {
      for (const row of db.all(
        `SELECT id, turn_json, assignment_json FROM turn_jobs WHERE thread_key IS NULL AND delivered = 0`,
      )) keyStopThreadRow(db, row);
    }
    db.exec('CREATE INDEX IF NOT EXISTS turn_jobs_thread_key_idx ON turn_jobs(thread_key)');
    db.exec(
      `CREATE INDEX IF NOT EXISTS turn_jobs_stop_notice_idx
       ON turn_jobs (stop_notice_at) WHERE stop_notice_at IS NOT NULL`,
    );
    db.exec('CREATE INDEX IF NOT EXISTS turn_jobs_instance_id_idx ON turn_jobs(agent_instance_id)');
    db.exec('CREATE INDEX IF NOT EXISTS turn_jobs_submission_id_idx ON turn_jobs(submission_id)');
    db.exec(`CREATE INDEX IF NOT EXISTS turn_jobs_actor_context_idx ON turn_jobs(
      json_extract(runtime_plan_json, '$.conversation.continuityKey'),
      json_extract(runtime_plan_json, '$.actorMembershipId'),
      json_extract(runtime_plan_json, '$.agentId'),
      CAST(json_extract(turn_json, '$.messageTs') AS REAL) DESC
    ) WHERE runtime_plan_json IS NOT NULL AND dispatch_receipt_json IS NOT NULL`);
    // Keep this predicate aligned with hasPending and listPending. Recovery
    // rows remain durable but must not participate in automatic dispatch.
    db.exec(
      `CREATE INDEX IF NOT EXISTS turn_jobs_pending_idx
       ON turn_jobs (execution_authority, enqueued_at)
       WHERE delivered = 0 AND status != 'recovery_required'`,
    );
    db.exec(
      `CREATE TABLE IF NOT EXISTS slack_agent_bindings (
        continuity_key TEXT PRIMARY KEY,
        instance_id TEXT NOT NULL,
        uid TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
    );
    if (!db.all('PRAGMA table_info(slack_agent_bindings)').some(c => c.name === 'mirror_job_id')) {
      db.exec('ALTER TABLE slack_agent_bindings ADD COLUMN mirror_job_id TEXT');
    }
    // Node only in practice: the host stages each turn's input here too, so
    // an agent render after a process restart can still read it (see
    // src/agents/turn-input.ts). Cloudflare stages in the agent object.
    db.exec(
      `CREATE TABLE IF NOT EXISTS slack_turn_inputs (
        turn_job_id TEXT PRIMARY KEY,
        input_json TEXT NOT NULL,
        staged_at INTEGER NOT NULL
      )`,
    );
    // This ephemeral beta bridge mixed per-turn Slack coordinates with Flue
    // identity. RuntimePlanV2 now carries immutable coordinates and the binding
    // table is the sole long-lived incarnation pin.
    db.exec('DROP TABLE IF EXISTS slack_agent_execution_contexts');
  }

  /**
   * Persist a job write-once by id. Returns true when newly enqueued, false
   * when the id already existed (a duplicate enqueue — ignored). The caller
   * arms the alarm regardless: re-arming for an already-queued job is harmless.
   * A web turn is queued by its own admission; here only its repeat is taken.
   */
  enqueue(job: TurnJob): boolean {
    if (namesWebConversation(...jobCoordinates(job))) {
      if (this.db.get('SELECT 1 FROM turn_jobs WHERE id = ?', job.id)) return false;
      refuseWebCoordinates('The turn queue', ...jobCoordinates(job));
    }
    if (!job.turn.agentAsk?.handedBack || !storedPayer(this.db, job.assignment)) this.purgeExpired();
    return this.insert(job);
  }

  /** Composite Slack admission already owns the StateDb transaction. */
  enqueueInTransaction(job: TurnJob): boolean {
    // Don't expire the answering guest between verification and insert.
    if (!job.turn.agentAsk?.handedBack || !storedPayer(this.db, job.assignment)) this.purgeExpired('borrowed');
    return this.insert(job);
  }

  /**
   * Agent-to-Agent asks this thread admitted from one person's message
   * (`agentAsk.originMessageTs`), terminal rows included until they age out.
   */
  countAgentAskTurns(job: Pick<TurnJob, 'turn' | 'assignment'>, originMessageTs: string): number {
    const threadKey = stopThreadKeyOf(job.turn, job.assignment);
    if (!threadKey) return 0;
    const row = this.db.get(
      `SELECT COUNT(*) AS used FROM turn_jobs
       WHERE thread_key = ? AND json_extract(turn_json, '$.agentAsk.originMessageTs') = ?`,
      threadKey,
      originMessageTs,
    );
    return Number(row?.used ?? 0);
  }

  /** Verify every cycle, including edits and information-only rows, before reading any text. */
  private foreignMembers(headId: string, payer: TurnPayer, requester: string): string[] {
    return this.db.all(
      `SELECT id, turn_json, json_extract(assignment_json, '$.agentId') AS agent
       FROM turn_jobs WHERE thread_key = (SELECT thread_key FROM turn_jobs WHERE id = ?)
         AND fold_json IS NOT NULL AND json_extract(fold_json, '$.headId') = ?`,
      headId, headId,
    ).flatMap((row) => {
      try {
        if (permitsContributor(payer, String(row.agent), storedTurn(row.turn_json), requester)) return [];
      } catch { /* An unreadable member has no verified author. */ }
      return [String(row.id)];
    });
  }

  /** An ask or hand-back repeats the human's identity, but its source may have folded other people. */
  permitsPaidJob(job: Pick<TurnJob, 'id' | 'turn' | 'assignment'>, payer: TurnPayer): boolean {
    const { turn, assignment } = job;
    if (!permitsContributor(payer, assignment.agentId, turn) ||
        this.foreignMembers(job.id, payer, turn.userId).length) return false;
    if (!turn.agentAsk && turn.frontDesk?.via !== 'handoff') return true;
    const thread = stopThreadKeyOf(turn, assignment);
    if (!thread) return false;
    const origins = this.db.all(
      `SELECT id, turn_json, json_extract(assignment_json, '$.agentId') AS agent,
              json_extract(turn_json, '$.agentAsk.originMessageTs') AS origin
       FROM turn_jobs WHERE thread_key = ? AND id != ?
         AND ((message_ts = ? AND json_extract(turn_json, '$.agentAsk') IS NULL)
           OR json_extract(turn_json, '$.agentAsk.originMessageTs') = ?)
         AND (? IS NULL OR json_extract(assignment_json, '$.agentId') = ?)`,
      thread, job.id, turn.agentAsk?.originMessageTs ?? turn.messageTs, turn.agentAsk?.originMessageTs ?? null,
      turn.frontDesk?.fromAgentId ?? null, turn.frontDesk?.fromAgentId ?? null,
    );
    // A guest may answer after the root expires. Recheck its whole remaining chain.
    const ask = turn.agentAsk;
    const anchored = origins.some(row => row.origin == null) || (ask?.handedBack && origins.some(row =>
      row.agent === ask.fromAgentId && storedTurn(row.turn_json).agentAsk?.threadOwnerAgentId === assignment.agentId));
    return Boolean(anchored) && origins.every((row) => {
      if (typeof row.agent !== 'string') return false;
      const source = { ...payer, agentId: row.agent };
      return permitsContributor(source, row.agent, storedTurn(row.turn_json), turn.userId) &&
        !this.foreignMembers(String(row.id), source, turn.userId).length;
    });
  }

  /**
   * Whether `job`'s Agent already has a turn in this thread from the same
   * exchange that has not started (no attempt recorded yet, so it has not
   * read the thread): an ask, or its turn as one of the Agents the person's
   * message mentioned. That turn reads the thread when it runs, a later
   * message included, so asking the Agent again would only repeat it. A row
   * an unfinished stop holds does not count: its ending may drop it, and a
   * message posted after the stop runs as an ordinary turn.
   */
  hasQueuedExchangeTurn(job: Pick<TurnJob, 'turn' | 'assignment'>, originMessageTs: string): boolean {
    const payer = storedPayer(this.db, job.assignment);
    if (!permitsContributor(payer, job.assignment.agentId, job.turn)) return false;
    const threadKey = stopThreadKeyOf(job.turn, job.assignment);
    if (!threadKey) return false;
    return this.db.all(
      `SELECT stop_json, turn_json FROM turn_jobs
       WHERE thread_key = ? AND delivered = 0 AND status = 'pending' AND attempts = 0
         AND dispatch_envelope_json IS NULL
         AND json_extract(assignment_json, '$.agentId') = ?
         AND (json_extract(turn_json, '$.agentAsk.originMessageTs') = ?
           OR (json_extract(turn_json, '$.coAddressed') IS NOT NULL
             AND json_extract(turn_json, '$.messageTs') = ?))`,
      threadKey,
      job.assignment.agentId,
      originMessageTs,
      originMessageTs,
    ).some((row) => this.effectiveStop(parseTurnStopRecord(row.stop_json))?.role !== 'held' &&
      (!payer || permitsContributor(payer, job.assignment.agentId, storedTurn(row.turn_json), job.turn.userId)));
  }

  /**
   * While a queued delivery is processed, jobs admitted for its Slack event
   * record when the delivery was received rather than when it was admitted.
   * Returns the release function; call it once processing ends. The direct
   * path's receipt (TagStateStore.noteSlackDelivery) releases nothing, its
   * turn being admitted from the Worker, so a note is dropped a minute after
   * it was made (RECEIPT_NOTE_TTL_MS): a delivery that becomes no turn keeps
   * no entry.
   */
  noteReceipt(eventId: string, receivedAt: number): () => void {
    const notedAt = this.now();
    for (const [noted, note] of this.receiptTimes) {
      if (notedAt - note.notedAt > RECEIPT_NOTE_TTL_MS) this.receiptTimes.delete(noted);
    }
    this.receiptTimes.set(eventId, { receivedAt, notedAt });
    return () => {
      if (this.receiptTimes.get(eventId)?.receivedAt === receivedAt) this.receiptTimes.delete(eventId);
    };
  }

  private insert(job: TurnJob): boolean {
    dmShapedWebTurn(job.turn);
    const enqueuedAt = this.now();
    const threadKey = stopThreadKeyOf(job.turn, job.assignment);
    // A web conversation's purge finds its turns by thread key, so a row without one would outlive it.
    if (!threadKey && isWebConversationId(job.turn.channelId)) throw new Error('A web conversation turn needs a thread key.');
    const messageTs = validSlackTs(job.turn.messageTs) ? job.turn.messageTs : null;
    const executionAuthority = job.executionAuthority ?? 'legacy';
    const receipt = executionAuthority === 'legacy' ? midRunReceiptOf(job) : undefined;
    // Before the row: once a turn exists, its runner may be addressed.
    this.objects?.recordThreadRunner(runnerKeyOf(job));
    const inserted = this.db.run(
      `INSERT OR IGNORE INTO turn_jobs (
        id, evt_key, msg_key, turn_json, assignment_json, run_id, execution_authority,
        attempts, delivered, status, enqueued_at, received_at, thread_key, message_ts, progress_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, 'pending', ?, ?, ?, ?, ?)`,
      job.id,
      job.evtKey,
      job.msgKey,
      JSON.stringify(job.turn),
      JSON.stringify(job.assignment),
      job.runId ?? null,
      executionAuthority,
      enqueuedAt,
      Math.min(this.receiptTimes.get(job.turn.eventId)?.receivedAt ?? enqueuedAt, enqueuedAt),
      threadKey ?? null,
      messageTs,
      // The mid-run 👀 is the turn's receipt from the start (KTD9): Chickpea's
      // own, owed removal, and written before Slack is asked to add it, so no
      // path can see the turn without it.
      JSON.stringify(receipt ? { slackInteraction: { acknowledgment: receipt } } : {}),
    );
    if (inserted.changes !== 1) return false;
    // A message posted before an unfinished stop that Slack delivers late is
    // held too; one posted after the stop runs as an ordinary turn (KTD2).
    if (threadKey && messageTs && executionAuthority === 'legacy') {
      const head = this.unfinishedStopHead(threadKey);
      if (head && compareSlackTs(messageTs, head.record.cutoffTs) < 0) {
        this.writeStopRecord(job.id, { schemaVersion: 1, role: 'held', headId: head.id, at: enqueuedAt });
      }
    }
    return true;
  }

  // ── stops (KTD1, KTD2) ──────────────────────────────────────────────────

  /**
   * Decide a matched stop or check-in (or report a plain message) against the
   * thread's undelivered rows, in one transaction. A stop is recorded, a
   * check-in gets its run's route, and a thread with nothing to steer answers
   * `enqueue`: the message is an ordinary turn, and `enqueue` (when given) is
   * inserted in the same transaction, so a stop right after the thread's
   * first message can never be queued behind it as an ordinary turn.
   */
  steer(request: TurnSteeringRequest, enqueue?: TurnJob): TurnSteeringDecision {
    refuseWebCoordinates('Steering', request?.threadKey, ...(enqueue ? jobCoordinates(enqueue) : []));
    validateSteeringRequest(request, enqueue);
    if (enqueue) this.purgeExpired();
    return this.db.transaction(() => this.decideSteering(request, enqueue));
  }

  /**
   * A stop asked of a web conversation's running turn by its own store,
   * inside the transaction that found the generation live and the stop its
   * person's (WebChatStoreLogic.retirement). Nothing else steers a web thread
   * from outside its admission. The stop's cutoff is read here, one
   * microsecond after the last turn the thread holds: it takes the turns the
   * thread holds now and none admitted later, whatever clock the caller keeps.
   */
  stopWebTurnInTransaction(request: Omit<Extract<TurnSteeringRequest, { kind: 'stop' }>, 'cutoffTs'>): TurnSteeringDecision {
    const stop = (micros: bigint) => ({ ...request, cutoffTs: `${micros / 1_000_000n}.${String(micros % 1_000_000n).padStart(6, '0')}` });
    validateSteeringRequest(stop(0n));
    const held = this.threadRows(request.threadKey).map((row) => (row.messageTs && slackTimestampUnits(row.messageTs)) || 0n);
    return this.decideSteering(stop(held.reduce((last, ts) => ts > last ? ts : last, 0n) + 1n));
  }

  /**
   * `steer` inside a caller's transaction (a composite Slack admission). It
   * runs no transaction of its own: Node's store has no savepoints.
   */
  steerInTransaction(request: TurnSteeringRequest, enqueue?: TurnJob): TurnSteeringDecision {
    validateSteeringRequest(request, enqueue);
    if (enqueue) this.purgeExpired('borrowed');
    return this.decideSteering(request, enqueue);
  }

  /**
   * The conversations of one DM channel with an undelivered run that
   * `requesterUserId` started (their stop thread keys, at most `limit`), so a
   * top-level stop or check-in in a DM can find the one running thread it
   * means (KTD1). Rows an older release left unkeyed are keyed on the way.
   */
  runningDirectThreadKeys(
    input: { workspaceId: string; channelId: string; requesterUserId: string },
    limit = 2,
  ): string[] {
    refuseWebCoordinates('A top-level DM', input?.channelId);
    for (const part of [input.workspaceId, input.channelId]) {
      validateBoundedString(part, 'DM coordinate', 128);
      if (part.includes(':')) throw new Error('Flue DM coordinate is invalid.');
    }
    validateBoundedString(input.requesterUserId, 'requester user id', 128);
    const prefix = `${input.workspaceId}:${input.channelId}:`;
    const keys = new Set<string>();
    for (const row of this.db.all(
      `SELECT DISTINCT thread_key FROM turn_jobs
       WHERE thread_key >= ? AND thread_key < ? AND ${PENDING_ROW}
         AND execution_authority = 'legacy' AND json_extract(turn_json, '$.userId') = ?
       ORDER BY thread_key LIMIT ?`,
      prefix,
      `${input.workspaceId}:${input.channelId};`,
      input.requesterUserId,
      limit,
    )) keys.add(String(row.thread_key));
    for (const row of this.db.all(
      `SELECT id, turn_json, assignment_json FROM turn_jobs
       WHERE thread_key IS NULL AND ${PENDING_ROW} AND execution_authority = 'legacy'
         AND json_extract(turn_json, '$.userId') = ?`,
      input.requesterUserId,
    )) {
      const keyed = keyStopThreadRow(this.db, row);
      if (keyed?.threadKey.startsWith(prefix)) keys.add(keyed.threadKey);
    }
    return [...keys].slice(0, limit);
  }

  private decideSteering(request: TurnSteeringRequest, enqueue?: TurnJob): TurnSteeringDecision {
    const rows = this.threadRows(request.threadKey);
    if (request.kind === 'stop') {
      // Idempotent: while the thread's stopped row is undelivered, a later
      // stop (the Stop button after a typed stop) returns that first stop and
      // holds nothing more.
      const postedBefore = (row: StopThreadRow) =>
        row.messageTs !== undefined && compareSlackTs(row.messageTs, request.cutoffTs) < 0;
      // A press on an Agent app's Stop acts only on rows speaking as its bot,
      // so another run going in the same thread neither hides nor loses its own.
      const own = request.speakerBotUserId === undefined
        ? rows
        : rows.filter((row) => row.ownBotUserId === request.speakerBotUserId);
      const stopped = own.find((row) => row.stop?.role === 'stopped');
      const before = own.filter(postedBefore);
      const head = stopped ?? before.find((row) => row.dispatched) ?? before[0];
      if (head) {
        return this.otherAgent(request, head.id) ?? {
          outcome: 'stopped',
          stop: stopped ? this.stopResult(stopped.id, false) : this.recordStop(request, before, head),
        };
      }
      if (rows.some(postedBefore)) return { outcome: 'other_speaker' };
    } else if (request.kind === 'check_in' && rows.length > 0) {
      const head = rows.find((row) => row.dispatched) ?? rows[0]!;
      return this.otherAgent(request, head.id) ??
        { outcome: 'check_in', run: this.runRoute(head.id, rows.length) };
    }
    return {
      outcome: 'enqueue',
      undelivered: rows.length > 0,
      ...(enqueue ? { enqueued: this.insert(enqueue) } : {}),
    };
  }

  /**
   * R3: a stop or check-in bound to one Agent never acts on another Agent's
   * run (a handoff leaves the previous owner's run going). The decision names
   * the run's Agent, so admission can check the sender against it and decide
   * again bound to it. An unreadable row's Agent is '' and never matches.
   */
  private otherAgent(
    request: Extract<TurnSteeringRequest, { kind: 'stop' | 'check_in' }>,
    rowId: string,
  ): Extract<TurnSteeringDecision, { outcome: 'other_agent' }> | undefined {
    if (request.agentId === undefined) return undefined;
    const row = this.db.get(
      `SELECT json_extract(assignment_json, '$.agentId') AS agent_id FROM turn_jobs WHERE id = ?`,
      rowId,
    );
    const agentId = typeof row?.agent_id === 'string' ? row.agent_id : '';
    return agentId === request.agentId ? undefined : { outcome: 'other_agent', agentId };
  }

  /**
   * The stop transaction. The run's head row (the one whose dispatch started,
   * else the oldest posted before the stop's own Slack timestamp) is stamped
   * with the stop; every other undelivered row posted before that timestamp
   * that has not dispatched is held, so it can never dispatch.
   */
  private recordStop(
    request: Extract<TurnSteeringRequest, { kind: 'stop' }>,
    before: StopThreadRow[],
    head: StopThreadRow,
  ): TurnStopResult {
    const at = this.now();
    const record: TurnStopHeadRecordV1 = {
      schemaVersion: 1,
      role: 'stopped',
      source: request.source,
      stopperUserId: request.stopperUserId,
      cutoffTs: request.cutoffTs,
      stoppedAt: at,
    };
    this.db.run(
      `UPDATE turn_jobs SET stop_json = ?, stop_notice_at = ?, stop_notice_attempts = 0
       WHERE id = ?`,
      JSON.stringify(record),
      at,
      head.id,
    );
    for (const row of before) {
      // A dispatched row cannot be held back; only the head's Flue work is
      // aborted. A released row is an ordinary queued turn again.
      if (row === head || row.dispatched || (row.stop && row.stop.role !== 'released')) continue;
      this.writeStopRecord(row.id, { schemaVersion: 1, role: 'held', headId: head.id, at });
    }
    return this.stopResult(head.id, true);
  }

  private stopResult(headId: string, created: boolean): TurnStopResult {
    const row = this.db.get(
      `SELECT ${TURN_JOB_SELECT_COLUMNS}, thread_key FROM turn_jobs WHERE id = ?`,
      headId,
    ) as unknown as TurnJobRow & { thread_key: string | null };
    const job = this.decodeRow(row);
    const record = job.stop as TurnStopHeadRecordV1;
    return {
      created,
      headId,
      runnerKey: runnerKeyOf(job),
      executor: rowExecutor(row),
      agentId: job.assignment.agentId,
      record,
      held: messageRows(this.stopMembers(row.thread_key ?? undefined, headId, 'held')).length,
      ...(job.dispatchEnvelope ? { dispatchEnvelope: job.dispatchEnvelope } : {}),
      ...(job.dispatchReceipt ? { dispatchReceipt: job.dispatchReceipt } : {}),
    };
  }

  private runRoute(id: string, undelivered: number): TurnRunRoute {
    const row = this.db.get(
      `SELECT ${TURN_JOB_SELECT_COLUMNS} FROM turn_jobs WHERE id = ?`,
      id,
    ) as unknown as TurnJobRow;
    const job = this.decodeRow(row);
    return {
      turnJobId: id,
      runnerKey: runnerKeyOf(job),
      executor: rowExecutor(row),
      agentId: job.assignment.agentId,
      requesterUserId: job.turn.userId,
      dispatched: job.dispatchStartedAt !== undefined,
      undelivered,
    };
  }

  /**
   * The thread's undelivered compatibility rows, oldest first, through the
   * `thread_key` index. Rows an older release wrote carry no key: those few
   * are decoded, keyed on the way, and kept when they belong to the thread.
   */
  private threadRows(threadKey: string): StopThreadRow[] {
    const rows: StopThreadRow[] = [];
    const read = (row: Record<string, unknown>, messageTs: unknown) => {
      const stop = row.stop_json ? this.effectiveStop(parseTurnStopRecord(row.stop_json)) : undefined;
      rows.push({
        id: String(row.id),
        ...(typeof messageTs === 'string' ? { messageTs } : {}),
        ...(stop ? { stop } : {}),
        dispatched: row.dispatch_started_at !== null && row.dispatch_started_at !== undefined,
        ...(row.speaker_kind === 'own_bot' && typeof row.speaker_bot === 'string' ? { ownBotUserId: row.speaker_bot } : {}),
        enqueuedAt: Number(row.enqueued_at),
        order: Number(row.row_order),
      });
    };
    for (const row of this.db.all(
      `SELECT rowid AS row_order, id, message_ts, stop_json, dispatch_started_at, enqueued_at, ${SPEAKER_COLUMNS}
       FROM turn_jobs
       WHERE thread_key = ? AND ${PENDING_ROW} AND execution_authority = 'legacy'`,
      threadKey,
    )) read(row, row.message_ts);
    for (const row of this.db.all(
      `SELECT rowid AS row_order, id, turn_json, assignment_json, stop_json,
         dispatch_started_at, enqueued_at, ${SPEAKER_COLUMNS}
       FROM turn_jobs
       WHERE thread_key IS NULL AND ${PENDING_ROW} AND execution_authority = 'legacy'`,
    )) {
      const keyed = keyStopThreadRow(this.db, row);
      if (keyed?.threadKey === threadKey) read(row, keyed.messageTs);
    }
    return rows.sort((left, right) => left.enqueuedAt - right.enqueuedAt || left.order - right.order);
  }

  /** The thread's stopped head whose ending has not finished, if any. */
  private unfinishedStopHead(
    threadKey: string,
  ): { id: string; record: TurnStopHeadRecordV1 } | undefined {
    for (const row of this.db.all(
      `SELECT id, stop_json FROM turn_jobs
       WHERE thread_key = ? AND stop_json IS NOT NULL AND ${PENDING_ROW}`,
      threadKey,
    )) {
      const record = parseTurnStopRecord(row.stop_json);
      if (record?.role === 'stopped' && !record.ending) return { id: String(row.id), record };
    }
    return undefined;
  }

  /**
   * Rows whose stop record names `headId` in `role`, oldest first, each with
   * the 👀 Chickpea added to its message and still owes removing (KTD9).
   */
  private stopMembers(
    threadKey: string | undefined,
    headId: string,
    role: TurnStopMemberRecordV1['role'],
  ): TurnStopFinish['rows'] {
    if (!threadKey) return [];
    return this.db.all(
      `SELECT id, run_id, message_ts, stop_json, progress_json FROM turn_jobs
       WHERE thread_key = ? AND stop_json IS NOT NULL
       ORDER BY enqueued_at, rowid`,
      threadKey,
    ).filter((row) => {
      const record = parseTurnStopRecord(row.stop_json);
      return record?.role === role && record.headId === headId;
    }).map(endedRowOf);
  }

  /**
   * Of the messages a stop ended, the follow-ups its stopped run had read:
   * the head's members, once the head dispatched with them in its prompt.
   */
  private readByStoppedRun(headId: string, rows: readonly TurnEndedRow[]): number {
    const head = this.db.get('SELECT dispatch_started_at FROM turn_jobs WHERE id = ?', headId);
    if (head?.dispatch_started_at === null || head?.dispatch_started_at === undefined) return 0;
    return messageRows(rows).filter((row) => {
      const record = parseTurnFoldRecord(
        this.db.get('SELECT fold_json FROM turn_jobs WHERE id = ?', row.id)?.fold_json,
      );
      return record?.headId === headId && record.received;
    }).length;
  }

  private writeStopRecord(id: string, record: TurnStopRecordV1): void {
    this.db.run('UPDATE turn_jobs SET stop_json = ? WHERE id = ?', JSON.stringify(record), id);
  }

  /**
   * A hold only holds while its stop is unfinished: once the head settled
   * without an ending (an older release delivered it, say), or the head is
   * gone, the row is an ordinary turn again.
   */
  private effectiveStop(record: TurnStopRecordV1 | undefined): TurnStopRecordV1 | undefined {
    if (record?.role !== 'held') return record;
    const head = this.db.get(
      'SELECT delivered, status, stop_json FROM turn_jobs WHERE id = ?',
      record.headId,
    );
    const headRecord = head ? parseTurnStopRecord(head.stop_json) : undefined;
    const holding = head !== undefined && Number(head.delivered) === 0 &&
      head.status !== 'recovery_required' &&
      headRecord?.role === 'stopped' && !headRecord.ending;
    return holding ? record : { ...record, role: 'released' };
  }

  /**
   * The stopped ending (KTD3) drops the rows the stop holds, or releases them
   * on a completion race (R22), and records that ending on the head, all in
   * one transaction. A dropped row keeps the existing `done` status
   * (delivered), so an older release never dispatches it again or maps it to
   * `error`. The first ending stands: a repeat returns it whatever outcome it
   * asks for. Undefined when the row carries no stop.
   */
  finishStop(headId: string, outcome: 'dropped' | 'released'): TurnStopFinish | undefined {
    validateBoundedString(headId, 'TurnJob id', 256);
    if (outcome !== 'dropped' && outcome !== 'released') throw new Error('Stop ending is invalid.');
    return this.db.transaction(() => this.finishStopRows(headId, outcome));
  }

  /**
   * The ending's statements alone, with no transaction of its own, so a
   * terminal write can release a stop it settles (see releaseStop). The head
   * is written last: an interrupted ending is finished by the next call.
   */
  private finishStopRows(headId: string, outcome: 'dropped' | 'released'): TurnStopFinish | undefined {
    const head = this.db.get('SELECT stop_json, thread_key FROM turn_jobs WHERE id = ?', headId);
    const record = head ? parseTurnStopRecord(head.stop_json) : undefined;
    if (record?.role !== 'stopped') return undefined;
    const threadKey = head?.thread_key ? String(head.thread_key) : undefined;
    if (record.ending) {
      const rows = this.stopMembers(threadKey, headId, record.ending.outcome);
      return {
        outcome: record.ending.outcome,
        count: record.ending.count,
        read: this.readByStoppedRun(headId, rows),
        rows,
        record,
      };
    }
    const at = this.now();
    const rows = this.stopMembers(threadKey, headId, 'held');
    const member = JSON.stringify({ schemaVersion: 1, role: outcome, headId, at });
    for (const row of rows) {
      if (outcome === 'dropped') {
        this.db.run(
          `UPDATE turn_jobs SET delivered = 1, status = 'done', stop_json = ?
           WHERE id = ? AND delivered = 0`,
          member,
          row.id,
        );
      } else {
        this.db.run('UPDATE turn_jobs SET stop_json = ? WHERE id = ?', member, row.id);
      }
    }
    const count = messageRows(rows).length;
    const ended: TurnStopHeadRecordV1 = { ...record, ending: { outcome, count, at } };
    this.db.run('UPDATE turn_jobs SET stop_json = ? WHERE id = ?', JSON.stringify(ended), headId);
    return { outcome, count, read: this.readByStoppedRun(headId, rows), rows, record: ended };
  }

  /**
   * A stopped head settled without the stopped ending (a failure final, a
   * recovery, a path that never read the stop): its held rows run as ordinary
   * turns, so no teammate's message is stranded. A delivered head owes its
   * runner nothing more; one held for recovery may still run in Flue, so its
   * notice stays owed. Plain statements only: callers may hold a transaction.
   */
  private releaseStop(id: string): void {
    const row = this.db.get(
      'SELECT delivered, stop_json, stop_notice_at FROM turn_jobs WHERE id = ?',
      id,
    );
    if (!row?.stop_json) return;
    if (Number(row.delivered) === 1 && row.stop_notice_at !== null && row.stop_notice_at !== undefined) {
      this.db.run('UPDATE turn_jobs SET stop_notice_at = NULL WHERE id = ?', id);
    }
    const record = parseTurnStopRecord(row.stop_json);
    if (record?.role === 'stopped' && !record.ending) this.finishStopRows(id, 'released');
  }

  // ── follow-ups ──────────────────────────────────────────────────────────

  /**
   * Claim the head's follow-ups (see TurnFoldRequest), in one transaction
   * with every stop: a stop and a fold can never interleave. The members are
   * the contiguous run of the head's runner queue after it (or after its
   * earlier members) that people typed to the same Agent as plain messages;
   * the first row that does not qualify ends it, so no other reply is ever
   * reordered behind a later message. A teammate's message is `informed`
   * while the head's run may use the requester's own connections (see
   * headUsesPersonalAccess). A head with a stop, or in a thread with an
   * unfinished stop, takes none. An edit of the head's message or of a
   * member joins with them wherever it waits (takeAttachedEdits), and the
   * claim reads it as readFoldClaim says. Rows already stamped for the
   * claim's cycle are returned again, so every retry and replay converges.
   */
  fold(request: TurnFoldRequest): TurnFoldClaim {
    validateFoldRequest(request);
    const { claim, confirmed, informed, toolBoundary, edits } = this.db.transaction(() => this.claimFold(request));
    if (confirmed > 0 || edits > 0) {
      emitTurnFold({ turnJobId: request.headId, late: confirmed, informed, turn: toolBoundary, edits });
    }
    return claim;
  }

  /**
   * The claim, and how many late members this call confirmed as read:
   * `informed` of them information only, `toolBoundary` of them taken at a
   * tool boundary; `edits` counts confirmed edit rows apart.
   */
  private claimFold(request: TurnFoldRequest): {
    claim: TurnFoldClaim;
    confirmed: number;
    informed: number;
    toolBoundary: number;
    edits: number;
  } {
    const head = this.db.get(
      `SELECT rowid AS row_order, id, turn_json, assignment_json, delivered, status, execution_authority,
         dispatch_started_at, agent_instance_id, stop_json, fold_json, thread_key, enqueued_at
       FROM turn_jobs WHERE id = ?`,
      request.headId,
    );
    const threadKey = typeof head?.thread_key === 'string' ? head.thread_key : undefined;
    const none = { claim: { messages: [], requesterText: '' }, confirmed: 0, informed: 0, toolBoundary: 0, edits: 0 };
    if (!head || !threadKey) return none;
    let headTurn: NormalizedSlackTurn;
    let headAssignment: ResolvedAssignment;
    try {
      headTurn = storedTurn(head.turn_json);
      headAssignment = JSON.parse(String(head.assignment_json)) as ResolvedAssignment;
    } catch {
      return none;
    }
    const payer = storedPayer(this.db, headAssignment);
    const plan = payer ? this.getFrozenRuntimePlan(request.headId)?.runtimePlan : undefined;
    if (!permitsPlan(payer, plan, headTurn)) return none;
    if (payer) {
      if (!permitsContributor(payer, headAssignment.agentId, headTurn)) return none;
      const foreign = this.foreignMembers(request.headId, payer, headTurn.userId);
      if (foreign.length && (plan || head.dispatch_started_at != null || request.phase !== 'start')) return none;
      // Old, undispatched groups can be split. Detached rows face their own
      // admission on dequeue. Never rewrite a frozen or dispatched request.
      for (const id of foreign) this.db.run('UPDATE turn_jobs SET fold_json = NULL WHERE id = ?', id);
      if ((headTurn.agentAsk || headTurn.frontDesk) && !this.permitsPaidJob({
        id: request.headId, turn: headTurn, assignment: headAssignment,
      }, payer)) return none;
    }
    let confirmed = 0;
    let informed = 0;
    let toolBoundary = 0;
    let edits = 0;
    if (request.phase !== 'start') {
      for (const { record, message } of this.foldMembers(threadKey, request.headId)) {
        if (record.cycle < 1 || record.cycle > request.received || record.received) continue;
        this.writeFoldRecord(message.turnJobId, { ...record, received: true });
        if (isEditTurn(message)) {
          edits += 1;
          continue;
        }
        if (record.role === 'absorbed') this.oweReadReceipt(message.turnJobId);
        confirmed += 1;
        if (record.role === 'informed') informed += 1;
        if (record.toolBoundary) toolBoundary += 1;
      }
    } else {
      // The head's own turn reads it from here on.
      this.oweReadReceipt(request.headId);
    }
    const cycle = request.phase === 'start' ? 0 : request.received + 1;
    const claim = (take: boolean) => {
      const members = this.foldMembers(threadKey, request.headId);
      const { messages, headText } = readFoldClaim({
        headTs: headTurn.messageTs,
        phase: request.phase,
        rows: take ? members.filter(({ record }) => record.cycle === cycle).map(({ message }) => message) : [],
      });
      return {
        claim: {
          messages,
          requesterText: foldedRequestText(
            headTurn,
            members.filter(({ record }) => record.cycle <= cycle).map(({ message }) => message),
          ),
          ...(request.phase === 'start'
            ? { receipts: this.unreadReceipts([request.headId, ...messages.map(({ turnJobId }) => turnJobId)]) }
            : {}),
          ...(headText === undefined ? {} : { headText }),
        },
        confirmed,
        informed,
        toolBoundary,
        edits,
      };
    };
    if (request.phase !== 'start' && !request.take) return claim(false);
    const dispatched = head.dispatch_started_at !== null && head.dispatch_started_at !== undefined;
    const headStop = head.stop_json ? this.effectiveStop(parseTurnStopRecord(head.stop_json)) : undefined;
    const headFold = this.effectiveFold(parseTurnFoldRecord(head.fold_json));
    const open = Number(head.delivered) === 0 && head.status === 'pending' &&
      head.execution_authority === 'legacy' &&
      (headStop === undefined || headStop.role === 'released') &&
      !holdsFold(headFold) &&
      !this.unfinishedStopHead(threadKey) &&
      foldableTurn(headTurn) &&
      (request.phase === 'start'
        ? !dispatched
        : dispatched && head.agent_instance_id === request.instanceId);
    if (!open || cycle > lastFoldCycle(request.phase)) return claim(true);
    const usesPersonalAccess = this.headUsesPersonalAccess(request.headId);
    const members = this.foldMembers(threadKey, request.headId);
    // The messages the head's run answers, from every cycle so far.
    const group = new Set([
      headTurn.messageTs,
      ...members.flatMap(({ message }) => isEditTurn(message) ? [] : [message.messageTs]),
    ]);
    // A cycle that already holds a message is a replay: it takes no new message, but it still takes edits.
    if (!members.some(({ record, message }) => record.cycle === cycle && !isEditTurn(message))) {
      this.takeFoldMessages({ payer, head, headTurn, headAssignment, threadKey, cycle, phase: request.phase, group, usesPersonalAccess });
    }
    this.takeAttachedEdits({ payer, headId: request.headId, headTurn, threadKey, cycle, phase: request.phase, group, usesPersonalAccess });
    return claim(true);
  }

  /**
   * The contiguous run of the head's runner queue after it that may join
   * this cycle (see fold): the first row that cannot join ends it. An edit
   * of a message in the group is stepped over without moving the order
   * check, since the attached pass takes it; any other edit ends the run.
   */
  private takeFoldMessages(input: {
    payer: TurnPayer | undefined;
    head: Record<string, unknown>;
    headTurn: NormalizedSlackTurn;
    headAssignment: ResolvedAssignment;
    threadKey: string;
    cycle: number;
    phase: TurnFoldRequest['phase'];
    group: Set<string>;
    usesPersonalAccess: boolean;
  }): void {
    const { head, headTurn, headAssignment, threadKey, cycle, group, usesPersonalAccess } = input;
    const headId = String(head.id);
    const runnerKey = runnerKeyOf({ turn: headTurn, assignment: headAssignment });
    let taken = 0;
    let lastTs = headTurn.messageTs;
    let chars = 0;
    for (const row of this.db.all(
      `SELECT id, turn_json, assignment_json, attempts, dispatch_started_at, stop_json, fold_json
       FROM turn_jobs
       WHERE thread_key = ? AND ${PENDING_ROW} AND execution_authority = 'legacy'
         AND (enqueued_at > ? OR (enqueued_at = ? AND rowid > ?))
       ORDER BY enqueued_at, rowid`,
      threadKey,
      Number(head.enqueued_at),
      Number(head.enqueued_at),
      Number(head.row_order),
    )) {
      let turn: NormalizedSlackTurn;
      let assignment: ResolvedAssignment;
      try {
        turn = storedTurn(row.turn_json);
        assignment = JSON.parse(String(row.assignment_json)) as ResolvedAssignment;
      } catch {
        break;
      }
      if (runnerKeyOf({ turn, assignment }) !== runnerKey) continue;
      if (isEditTurn(turn)) {
        if (group.has(turn.messageTs)) continue;
        break;
      }
      const fold = this.effectiveFold(parseTurnFoldRecord(row.fold_json));
      if (holdsFold(fold) && fold?.headId === headId) {
        lastTs = turn.messageTs;
        continue;
      }
      const stop = row.stop_json ? this.effectiveStop(parseTurnStopRecord(row.stop_json)) : undefined;
      const eligible = assignment.agentId === headAssignment.agentId &&
        permitsContributor(input.payer, assignment.agentId, turn, headTurn.userId) &&
        foldableTurn(turn) &&
        Number(row.attempts) === 0 &&
        (row.dispatch_started_at === null || row.dispatch_started_at === undefined) &&
        (stop === undefined || stop.role === 'released') &&
        (fold === undefined || fold.role === 'released') &&
        validSlackTs(turn.messageTs) && compareSlackTs(turn.messageTs, lastTs) > 0;
      if (!eligible || taken >= MAX_FOLDED_MESSAGES) break;
      if (taken > 0 && chars + turn.text.length > MAX_FOLDED_TEXT_CHARS) break;
      const informationOnly = foldedInformationOnly(turn.userId, headTurn.userId, usesPersonalAccess);
      this.writeFoldRecord(String(row.id), {
        schemaVersion: 1,
        role: informationOnly ? 'informed' : 'absorbed',
        headId,
        cycle,
        received: cycle === 0,
        ...(input.phase === 'turn' ? { toolBoundary: true as const } : {}),
        at: this.now(),
      });
      if (cycle === 0 && !informationOnly) this.oweReadReceipt(String(row.id));
      group.add(turn.messageTs);
      taken += 1;
      lastTs = turn.messageTs;
      chars += turn.text.length;
    }
  }

  /**
   * The attached pass: every waiting edit of a message in the group joins
   * this cycle, wherever it sits in the queue, so the run reads each
   * message's newest text (readFoldClaim). An edit adds no message, so only
   * the text cap applies, counting the earlier text a note shows. It owes no
   * receipt: its message's 👀 is that message's own row's.
   */
  private takeAttachedEdits(input: {
    payer: TurnPayer | undefined;
    headId: string;
    headTurn: NormalizedSlackTurn;
    threadKey: string;
    cycle: number;
    phase: TurnFoldRequest['phase'];
    group: ReadonlySet<string>;
    usesPersonalAccess: boolean;
  }): void {
    const { headId, headTurn, threadKey, cycle, group } = input;
    const stamped = this.foldMembers(threadKey, headId)
      .filter(({ record }) => record.cycle === cycle).map(({ message }) => message);
    const readNow = new Set(stamped.flatMap((row) => isEditTurn(row) ? [] : [row.messageTs]));
    if (input.phase === 'start') readNow.add(headTurn.messageTs);
    const cost = (row: Pick<ClaimedFoldRow, 'messageTs' | 'text' | 'edit'>) =>
      row.text.length + (row.edit && !readNow.has(row.messageTs) ? row.edit.previousText.length : 0);
    let chars = stamped.reduce((sum, row) => sum + cost(row), 0);
    for (const row of this.db.all(
      `SELECT id, turn_json, json_extract(assignment_json, '$.agentId') AS agent, attempts, dispatch_started_at, stop_json, fold_json
       FROM turn_jobs
       WHERE thread_key = ? AND ${PENDING_ROW} AND execution_authority = 'legacy'
         AND ${EDIT_TURN_JOB_ID_SQL} AND id != ?
       ORDER BY enqueued_at, rowid`,
      threadKey,
      headId,
    )) {
      let turn: NormalizedSlackTurn;
      try {
        turn = storedTurn(row.turn_json);
      } catch {
        continue;
      }
      if (!isEditTurn(turn) || !group.has(turn.messageTs) ||
          !permitsContributor(input.payer, String(row.agent), turn, headTurn.userId)) continue;
      const stop = row.stop_json ? this.effectiveStop(parseTurnStopRecord(row.stop_json)) : undefined;
      const fold = this.effectiveFold(parseTurnFoldRecord(row.fold_json));
      if (Number(row.attempts) !== 0 ||
          (row.dispatch_started_at !== null && row.dispatch_started_at !== undefined) ||
          (stop !== undefined && stop.role !== 'released') ||
          (fold !== undefined && fold.role !== 'released')) continue;
      if (chars > 0 && chars + cost(turn) > MAX_FOLDED_TEXT_CHARS) break;
      this.writeFoldRecord(String(row.id), {
        schemaVersion: 1,
        role: foldedInformationOnly(turn.userId, headTurn.userId, input.usesPersonalAccess) ? 'informed' : 'absorbed',
        headId,
        cycle,
        received: cycle === 0,
        ...(input.phase === 'turn' ? { toolBoundary: true as const } : {}),
        at: this.now(),
      });
      chars += cost(turn);
    }
  }

  /**
   * The newest message a head's run has read: its own request (an edit
   * head's reads to its edit, the Agent's reply before it included), or the
   * newest follow-up its model input holds (`received`). Undefined for a row
   * the store does not hold.
   */
  readThrough(headId: string): string | undefined {
    validateBoundedString(headId, 'TurnJob id', 256);
    const row = this.db.get('SELECT thread_key, turn_json FROM turn_jobs WHERE id = ?', headId);
    if (typeof row?.thread_key !== 'string') return undefined;
    let turn: NormalizedSlackTurn;
    try {
      turn = storedTurn(row.turn_json);
    } catch {
      return undefined;
    }
    if (typeof turn?.messageTs !== 'string') return undefined;
    return this.newestRead(row.thread_key, headId, turnRequestTs(turn));
  }

  private newestRead(threadKey: string, headId: string, headTs: string): string {
    return this.foldMembers(threadKey, headId)
      .filter(({ record }) => record.received)
      .reduce((newest, { message }) => compareSlackTs(message.messageTs, newest) > 0 ? message.messageTs : newest, headTs);
  }

  /** Rows whose fold record names `headId`, oldest first, whatever they read as now. */
  private foldMembers(
    threadKey: string,
    headId: string,
  ): Array<{ record: TurnFoldMemberRecordV1; message: ClaimedFoldRow }> {
    return this.db.all(
      `SELECT id, turn_json, fold_json FROM turn_jobs
       WHERE thread_key = ? AND fold_json IS NOT NULL AND json_extract(fold_json, '$.headId') = ?
       ORDER BY enqueued_at, rowid`,
      threadKey,
      headId,
    ).flatMap((row) => {
      const record = parseTurnFoldRecord(row.fold_json);
      if (!record) return [];
      let turn: NormalizedSlackTurn;
      try {
        turn = storedTurn(row.turn_json);
      } catch {
        // An unreadable member must not block its head's tombstone.
        return [];
      }
      return [{
        record,
        message: {
          turnJobId: String(row.id), userId: turn.userId, messageTs: turn.messageTs, text: turn.text,
          ...(record.role === 'informed' ? { informationOnly: true as const } : {}),
          ...(isEditTurn(turn) ? { edit: turn.edit } : {}),
        },
      }];
    });
  }

  /**
   * Whether the head's run may use the requester's own connections, as
   * runtimePlanUsesPersonalAccess reads its frozen plan; so it reads until a
   * plan is frozen. SQLite reads the JSON `false` as 0.
   */
  private headUsesPersonalAccess(headId: string): boolean {
    const row = this.db.get(
      `SELECT json_extract(runtime_plan_json, '$.usesPersonalAccess') AS uses_personal_access
       FROM turn_jobs WHERE id = ?`,
      headId,
    );
    return row?.uses_personal_access !== 0;
  }

  /**
   * The head's plan froze: decide its start members again, which a claim
   * before the freeze took as information only when a teammate sent them.
   * Plain statements: the freeze's transaction holds them.
   */
  private decideStartFoldRoles(headId: string, usesPersonalAccess: boolean): void {
    const head = this.db.get(
      `SELECT thread_key, json_extract(turn_json, '$.userId') AS user_id FROM turn_jobs WHERE id = ?`,
      headId,
    );
    if (typeof head?.thread_key !== 'string' || typeof head.user_id !== 'string') return;
    for (const { record, message } of this.foldMembers(head.thread_key, headId)) {
      if (record.cycle !== 0 || !holdsFold(record)) continue;
      const role = foldedInformationOnly(message.userId, head.user_id, usesPersonalAccess) ? 'informed' : 'absorbed';
      if (role === record.role) continue;
      this.writeFoldRecord(message.turnJobId, { ...record, role });
      if (role === 'absorbed') this.oweReadReceipt(message.turnJobId);
    }
  }

  /**
   * A run reads this row's message now: owe the swap of its 👀 for 👍
   * (`read: 'owed'`), written before any Slack call so every removal knows
   * the 👍 may be there. Only a 👀 Chickpea added and still owes removing;
   * a repeat is a no-op. Plain statements: the fold's transaction holds them.
   */
  private oweReadReceipt(id: string): void {
    const progress = this.getProgress(id);
    const acknowledgment = progress?.slackInteraction?.acknowledgment;
    if (!progress || !unreadMidRunReceipt(acknowledgment) || acknowledgment.read !== undefined) return;
    this.db.run(
      'UPDATE turn_jobs SET progress_json = ? WHERE id = ?',
      JSON.stringify({
        ...progress,
        slackInteraction: { ...progress.slackInteraction, acknowledgment: { ...acknowledgment, read: 'owed' } },
      }),
      id,
    );
  }

  /** Of these rows, those whose 👀 is still up and not yet swapped for 👍, in order. */
  private unreadReceipts(ids: string[]): TurnReadReceipt[] {
    return ids.flatMap((turnJobId) => {
      const acknowledgment = this.getProgress(turnJobId)?.slackInteraction?.acknowledgment;
      if (!unreadMidRunReceipt(acknowledgment)) return [];
      const { channelId, messageTs, name } = acknowledgment;
      return [{ turnJobId, receipt: { channelId, messageTs, name } }];
    });
  }

  private writeFoldRecord(id: string, record: TurnFoldMemberRecordV1): void {
    this.db.run('UPDATE turn_jobs SET fold_json = ? WHERE id = ?', JSON.stringify(record), id);
  }

  /**
   * An absorbed or informed member is held only while its head is open; once
   * the head ended any other way than settling it (a failure, a recovery, a
   * delivery by an older release, a discard, and any ending for an informed
   * member), it reads as released and runs as an ordinary turn, so no
   * message is ever stranded.
   */
  private effectiveFold(record: TurnFoldMemberRecordV1 | undefined): TurnFoldMemberRecordV1 | undefined {
    if (!record || !holdsFold(record)) return record;
    const head = this.db.get('SELECT delivered, status FROM turn_jobs WHERE id = ?', record.headId);
    const holding = head !== undefined && Number(head.delivered) === 0 && head.status !== 'recovery_required';
    return holding ? record : { ...record, role: 'released' };
  }

  /**
   * The head delivered: each member its run read ends with it (delivered,
   * `done`, its fold record `settled`), but only when Flue settled that run
   * completed, since only then did the reply answer it. Unread members, and
   * every member of a run that failed or was stopped, read as released, as
   * does an informed member, which the reply did not answer. Plain
   * statements, run before the head's own tombstone, so a repeat converges.
   * A settled member keeps its receipt (👀, or the 👍 that replaced it)
   * owed: the executor removes it once the reply posted (markDelivered
   * returns the member), and the interaction cleanup sweeps remove it when
   * that removal fails, like a delivered turn's.
   */
  private settleFoldMembers(headId: string): void {
    const head = this.db.get(
      `SELECT thread_key, json_extract(flue_settlement_json, '$.outcome') AS settled FROM turn_jobs WHERE id = ?`,
      headId,
    );
    if (typeof head?.thread_key !== 'string' || head.settled !== 'completed') return;
    for (const { record, message } of this.foldMembers(head.thread_key, headId)) {
      if (record.role !== 'absorbed' || !record.received) continue;
      this.db.run(
        `UPDATE turn_jobs SET delivered = 1, status = 'done', fold_json = ?
         WHERE id = ? AND delivered = 0 AND status = 'pending'`,
        JSON.stringify({ ...record, role: 'settled', at: this.now() }),
        message.turnJobId,
      );
    }
  }

  /** The follow-ups that ended with the head's delivery (see settleFoldMembers), oldest first. */
  settledFoldMembers(headId: string): TurnEndedRow[] {
    return this.db.all(
      `SELECT id, run_id, message_ts, progress_json FROM turn_jobs
       WHERE fold_json IS NOT NULL AND json_extract(fold_json, '$.headId') = ?
         AND json_extract(fold_json, '$.role') = 'settled'
       ORDER BY enqueued_at, rowid`,
      headId,
    ).map(endedRowOf);
  }

  // ── the stop outbox ─────────────────────────────────────────────────────

  /**
   * Stop notices due for delivery to the head row's executor, oldest first.
   * Like a runner hand-off, a notice stays owed until the runner acknowledges
   * it; a settled head owes none.
   */
  listDueStopNotices(now = this.now(), limit = STOP_NOTICE_BATCH): TurnStopNotice[] {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw new Error('Stop notice limit must be between 1 and 100.');
    }
    const rows = this.db.all(
      `SELECT ${TURN_JOB_SELECT_COLUMNS}, stop_notice_attempts FROM turn_jobs
       WHERE stop_notice_at IS NOT NULL AND stop_notice_at <= ? AND delivered = 0
       ORDER BY stop_notice_at LIMIT ?`,
      now,
      limit,
    ) as unknown as Array<TurnJobRow & { stop_notice_attempts: number }>;
    const notices: TurnStopNotice[] = [];
    const unreadable: string[] = [];
    for (const row of rows) {
      const job = this.decodeReadable(row, unreadable);
      if (!job) continue;
      if (job.stop?.role !== 'stopped') {
        this.acknowledgeStopNotice(job.id);
        continue;
      }
      // A build that runs no web turn submitted none: an envelope alone was prepared and never sent, so there
      // is no run to stop. A receipt or a settlement is a run Flue took, and an envelope whose turn needs
      // recovery may have been sent: those are still stopped.
      if (webTurnAwaitsSupport(job.turn.channelId) && !job.dispatchReceipt && !job.flueSettlement &&
          !(job.dispatchEnvelope && job.recoveryReason)) {
        this.deferStopNotice(job.id, now);
        continue;
      }
      const uid = job.dispatchReceipt?.uid ?? job.dispatchEnvelope?.uid ?? undefined;
      const guestSandboxKey = job.runtimePlan ? runtimePlanGuestSandboxKey(job.runtimePlan) : undefined;
      notices.push({
        turnJobId: job.id,
        runnerKey: runnerKeyOf(job),
        executor: rowExecutor(row),
        record: job.stop,
        attempts: Number(row.stop_notice_attempts),
        ...(job.dispatchEnvelope ? { instanceId: job.dispatchEnvelope.instanceId } : {}),
        ...(uid ? { uid } : {}),
        ...(job.dispatchReceipt ? { submissionId: job.dispatchReceipt.submissionId } : {}),
        ...(job.flueSettlement ? { settled: job.flueSettlement.outcome } : {}),
        ...(guestSandboxKey ? { guestSandboxKey } : {}),
      });
    }
    this.quarantineUnreadable(unreadable);
    return notices;
  }

  /** When the next stop notice falls due; undefined when none is owed. */
  nextStopNoticeDueAt(): number | undefined {
    const row = this.db.get(
      `SELECT MIN(stop_notice_at) AS due FROM turn_jobs
       WHERE stop_notice_at IS NOT NULL AND delivered = 0`,
    );
    return row?.due === null || row?.due === undefined ? undefined : Number(row.due);
  }

  /** The head's runner took the stop. */
  acknowledgeStopNotice(id: string): void {
    this.db.run('UPDATE turn_jobs SET stop_notice_at = NULL WHERE id = ?', id);
  }

  /** A delivery failed: try again after 1 s, doubling to 30 s. Returns when. */
  deferStopNotice(id: string, now = this.now()): number | undefined {
    const row = this.db.get(
      'SELECT stop_notice_attempts FROM turn_jobs WHERE id = ? AND stop_notice_at IS NOT NULL',
      id,
    );
    if (!row) return undefined;
    const attempts = Number(row.stop_notice_attempts ?? 0) + 1;
    const dueAt = now + Math.min(
      STOP_NOTICE_RETRY_MS * 2 ** Math.min(attempts - 1, 16),
      STOP_NOTICE_RETRY_MAX_MS,
    );
    this.db.run(
      'UPDATE turn_jobs SET stop_notice_at = ?, stop_notice_attempts = ? WHERE id = ?',
      dueAt,
      attempts,
      id,
    );
    return dueAt;
  }

  /**
   * Continue an OAuth-suspended Slack task as a fresh delivery into the same
   * Agent conversation. The original row may already be terminal (it posted
   * the authorization link); the continuation id makes callback replay
   * idempotent while the new plan resolves the newly-ready account live. A
   * web conversation's task is resumed by web admission, never here.
   */
  resumeAfterOAuth(originalTaskId: string, continuationId: string): boolean {
    const id = oauthResumeTurnJobId(continuationId);
    const row = this.db.get(
      `SELECT ${TURN_JOB_SELECT_COLUMNS} FROM turn_jobs WHERE id = ? LIMIT 1`,
      originalTaskId,
    ) as unknown as TurnJobRow | undefined;
    const original = row && this.decodeWithoutRunRecords(row);
    if (isWebConversationId(original?.turn.channelId)) return false;
    const existing = this.db.get(
      'SELECT id FROM turn_jobs WHERE id = ? LIMIT 1',
      id,
    ) as { id: string } | undefined;
    if (existing) return true;
    if (!original) return false;
    return this.enqueue({
      id,
      evtKey: `evt:${id}`,
      msgKey: id,
      turn: {
        ...original.turn,
        eventId: id,
        text: OAUTH_RESUME_TEXT,
      },
      assignment: original.assignment,
      executionAuthority: 'legacy',
    });
  }

  /** Undelivered jobs in enqueue order — the alarm's work list. */
  listPending(
    limit = 100,
    executionAuthority: RunExecutionAuthority = 'legacy',
  ): PendingTurnJob[] {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw new Error('Turn job limit must be between 1 and 100.');
    }
    const rows = this.db.all(
      `SELECT ${TURN_JOB_SELECT_COLUMNS}
       FROM turn_jobs
       WHERE delivered = 0 AND status != 'recovery_required' AND execution_authority = ?
       ORDER BY enqueued_at LIMIT ?`,
      executionAuthority,
      limit,
    ) as unknown as TurnJobRow[];
    return this.decodeSweep(rows);
  }

  /**
   * The alarm's work list: undelivered jobs in enqueue order, at most
   * `perThread` per conversation and `maxThreads` conversations. A long queue
   * of follow-ups in one thread cannot hide a new conversation behind it, and
   * each thread keeps its own order. Reads the pending index a page at a
   * time and stops once enough conversations are found.
   *
   * Only rows `executor` owns (default `alarm`) are listed, and a thread stops
   * at its first row the other executor owns, so the two never run one
   * conversation out of order. `dispatchedOnly` also stops a thread at its
   * first row whose Flue dispatch has not started: while thread runners
   * execute new turns, the alarm only finishes the turns it already dispatched.
   */
  listPendingByThread(input: {
    maxThreads: number;
    perThread: number;
    threadKey(job: PendingTurnJob): string;
    executionAuthority?: RunExecutionAuthority;
    executor?: TurnJobExecutor;
    dispatchedOnly?: boolean;
    /** Rows read at most, bounding the cost of one very long backlog. */
    scanLimit?: number;
  }): PendingTurnJob[] {
    const executor = input.executor ?? 'alarm';
    const perThread = new Map<string, number>();
    const closed = new Set<string>();
    const jobs: PendingTurnJob[] = [];
    this.scanPending(input.executionAuthority ?? 'legacy', input.scanLimit, (job) => {
      const key = input.threadKey(job);
      if (closed.has(key)) return;
      if ((job.executor ?? 'alarm') !== executor ||
          (input.dispatchedOnly && job.dispatchStartedAt === undefined)) {
        closed.add(key);
        return;
      }
      const listed = perThread.get(key) ?? 0;
      if (listed === 0 && perThread.size >= input.maxThreads) return;
      if (listed >= input.perThread) return;
      perThread.set(key, listed + 1);
      jobs.push(job);
    }, () => perThread.size >= input.maxThreads);
    return jobs;
  }

  /**
   * The next alarm-owned row of each conversation that may move to its thread
   * runner, oldest first, past rows its runner already owns. A thread stops at
   * a hand-off its runner has not confirmed (so a lost admission can never be
   * overtaken) and at an alarm row whose Flue dispatch started (the alarm
   * finishes that turn first), so no conversation runs two turns at once or
   * out of order. At most `limit` threads; hand a page over and list again.
   */
  listDispatchable(input: {
    limit: number;
    threadKey(job: PendingTurnJob): string;
    scanLimit?: number;
  }): PendingTurnJob[] {
    const seen = new Set<string>();
    const jobs: PendingTurnJob[] = [];
    this.scanPending('legacy', input.scanLimit, (job) => {
      if (jobs.length >= input.limit) return;
      const key = input.threadKey(job);
      if (seen.has(key)) return;
      if (job.executor === 'runner' && !job.handoff) return;
      seen.add(key);
      if (!job.handoff && job.dispatchStartedAt === undefined) jobs.push(job);
    }, () => jobs.length >= input.limit);
    return jobs;
  }

  dispatchableNow(id: string): PendingTurnJob | undefined {
    const row = this.db.get(
      `SELECT ${TURN_JOB_SELECT_COLUMNS}, thread_key FROM turn_jobs
       WHERE id = ? AND executor = 'alarm' AND dispatch_started_at IS NULL
         AND ${PENDING_ROW} AND execution_authority = 'legacy'`,
      id,
    ) as unknown as (TurnJobRow & { thread_key: string | null }) | undefined;
    if (typeof row?.thread_key !== 'string') return undefined;
    const job = this.decodeRow(row);
    const runner = runnerKeyOf(job);
    const held = this.db.all(
      `SELECT turn_json, assignment_json FROM turn_jobs
       WHERE (thread_key = ? OR thread_key IS NULL) AND id != ? AND executor != 'runner'
         AND ${PENDING_ROW} AND execution_authority = 'legacy'`,
      row.thread_key,
      id,
    ).some((other) => storedRunnerKey(other.turn_json, other.assignment_json) === runner);
    return !held && this.assignRunner(id) ? job : undefined;
  }

  /** Visit pending rows in enqueue order, a page at a time, until `done()`. */
  private scanPending(
    executionAuthority: RunExecutionAuthority,
    scanLimit = 1_000,
    visit: (job: PendingTurnJob) => void,
    done: () => boolean,
  ): void {
    const pageSize = 100;
    const unreadable: string[] = [];
    for (let offset = 0; offset < scanLimit; offset += pageSize) {
      const rows = this.db.all(
        `SELECT ${TURN_JOB_SELECT_COLUMNS}
         FROM turn_jobs
         WHERE ${PENDING_ROW} AND execution_authority = ?
         ORDER BY enqueued_at LIMIT ? OFFSET ?`,
        executionAuthority,
        pageSize,
        offset,
      ) as unknown as TurnJobRow[];
      for (const row of rows) {
        const job = this.decodeReadable(row, unreadable);
        if (job) visit(job);
      }
      if (rows.length < pageSize || done()) break;
    }
    // Parked only after the scan: a row leaving the pending set mid-scan
    // would move the next page's offset past an unread row, and a later turn
    // of that row's thread could be listed ahead of it.
    this.quarantineUnreadable(unreadable);
  }

  /** A sibling may change the start fold. Leave that turn on live reads. */
  hasFoldCandidate(id: string): boolean {
    return !!this.db.get(
      `SELECT 1 FROM turn_jobs WHERE thread_key = (SELECT thread_key FROM turn_jobs WHERE id = ?)
       AND id != ? AND ${PENDING_ROW} LIMIT 1`, id, id,
    );
  }

  /**
   * Whether an undelivered turn of the same conversation was enqueued before
   * this one: one running or waiting ahead of it there. A row without a
   * conversation key counts as behind.
   */
  queuedBehind(id: string): boolean {
    const self = this.db.get(
      'SELECT rowid AS row_order, thread_key, enqueued_at FROM turn_jobs WHERE id = ?',
      id,
    );
    if (typeof self?.thread_key !== 'string') return true;
    return this.db.get(
      `SELECT 1 AS ahead FROM turn_jobs
       WHERE thread_key = ? AND id != ? AND ${PENDING_ROW}
         AND (enqueued_at < ? OR (enqueued_at = ? AND rowid < ?))
       LIMIT 1`,
      self.thread_key,
      id,
      Number(self.enqueued_at),
      Number(self.enqueued_at),
      Number(self.row_order),
    ) !== undefined;
  }

  /**
   * Start handing a pending alarm row to its thread runner. The row is the
   * runner's from here on (the alarm never runs it again); it stays a
   * hand-off until the runner confirms its admission. False when it is no
   * longer a pending alarm row.
   */
  assignRunner(id: string): boolean {
    return this.db.run(
      `UPDATE turn_jobs SET executor = 'handoff', recovery_reason = NULL
       WHERE id = ? AND executor = 'alarm' AND ${PENDING_ROW}`,
      id,
    ).changes === 1;
  }

  /** The runner admitted the row durably. */
  confirmRunner(id: string): void {
    this.db.run(
      "UPDATE turn_jobs SET executor = 'runner' WHERE id = ? AND executor = 'handoff'",
      id,
    );
  }

  /** The thread runner key of a runner-owned row, whatever its status. */
  runnerThreadKey(
    id: string,
    threadKey: (turn: NormalizedSlackTurn, assignment: ResolvedAssignment) => string,
  ): string | undefined {
    const row = this.db.get(
      `SELECT turn_json, assignment_json FROM turn_jobs
       WHERE id = ? AND executor IN ('runner', 'handoff')`,
      id,
    );
    if (!row) return undefined;
    return threadKey(
      storedTurn(row.turn_json),
      JSON.parse(String(row.assignment_json)) as ResolvedAssignment,
    );
  }

  /**
   * A pending alarm row whose Flue dispatch had started. On a fresh state
   * store instance nothing observes it any more (its alarm ended with the
   * previous instance), so it is due for reattachment now.
   */
  hasInterruptedAlarmDispatch(): boolean {
    return this.db.get(
      `SELECT 1 AS pending FROM turn_jobs
       WHERE ${PENDING_ROW} AND executor = 'alarm' AND dispatch_started_at IS NOT NULL
       LIMIT 1`,
    ) !== undefined;
  }

  hasHandoffs(): boolean {
    return this.db.get(
      `SELECT 1 AS pending FROM turn_jobs WHERE ${PENDING_ROW} AND executor = 'handoff' LIMIT 1`,
    ) !== undefined;
  }

  /** Hand-offs whose runner admission is unconfirmed; re-admission is idempotent. */
  listHandoffs(limit: number): PendingTurnJob[] {
    return this.decodeSweep(this.db.all(
      `SELECT ${TURN_JOB_SELECT_COLUMNS} FROM turn_jobs
       WHERE ${PENDING_ROW} AND executor = 'handoff'
       ORDER BY enqueued_at LIMIT ?`,
      limit,
    ) as unknown as TurnJobRow[]);
  }

  /** The authoritative row a thread runner reads before it runs or reattaches. */
  runnerView(id: string): RunnerTurnJobView {
    const row = this.db.get(
      `SELECT ${TURN_JOB_SELECT_COLUMNS}, delivered, status FROM turn_jobs WHERE id = ?`,
      id,
    ) as unknown as (TurnJobRow & { delivered: number; status: string }) | undefined;
    if (!row) return { status: 'missing' };
    const executor = rowExecutor(row);
    if (row.status === 'recovery_required') return { status: 'recovery_required', executor };
    if (Number(row.delivered) === 1) {
      // The runner retries a delivered turn's cleanup from the decoded row.
      const job = row.progress_json.includes('"cleanup":"pending"') ? this.decodeWithoutRunRecords(row) : undefined;
      return {
        status: row.status === 'error' ? 'error' : 'done',
        executor,
        // A web turn names no cleanup below the level it needs, so no runner attempts one.
        ...(job && !webTurnAwaitsSupport(job.turn.channelId) ? { cleanupPending: true, job } : {}),
      };
    }
    const unreadable: string[] = [];
    const job = this.decodeReadable(row, unreadable);
    if (!job) {
      // Parked here too: the state alarm may not sweep a runner's rows soon.
      this.quarantineUnreadable(unreadable);
      return { status: 'recovery_required', executor };
    }
    return { status: 'pending', executor, job };
  }

  countPendingDeliveriesForWorkspace(workspaceId: string): number {
    const row = this.db.get(
      `SELECT COUNT(*) AS count
       FROM turn_jobs
       WHERE (
           delivered = 0
           OR (delivered = 1 AND progress_json LIKE '%"cleanup":"pending"%')
         )
         AND json_extract(turn_json, '$.workspaceId') = ?`,
      workspaceId,
    ) as { count?: number } | undefined;
    return Number(row?.count ?? 0);
  }

  /**
   * A retained turn's run, delivered or not, when its stored speaker is its
   * Agent app's own bot; undefined for any other turn, or one not retained.
   */
  ownBotRun(id: string): SlackRunSpeaker | undefined {
    const row = this.db.get(
      `SELECT json_extract(turn_json, '$.speaker') AS speaker, json_extract(assignment_json, '$.agentId') AS agent_id
       FROM turn_jobs WHERE id = ?`,
      id,
    ) as { speaker: string | null; agent_id: string | null } | undefined;
    if (!row?.speaker || !row.agent_id) return undefined;
    const speaker = JSON.parse(row.speaker) as SlackSpeaker;
    return speaker.kind === 'own_bot' ? { agentId: row.agent_id, speaker } : undefined;
  }

  getPendingByRunId(runId: string): PendingTurnJob | undefined {
    const row = this.db.get(
      `SELECT ${TURN_JOB_SELECT_COLUMNS}
       FROM turn_jobs
       WHERE delivered = 0 AND status != 'recovery_required'
         AND execution_authority = 'ledger' AND run_id = ?
       LIMIT 1`,
      runId,
    ) as unknown as TurnJobRow | undefined;
    if (!row) return undefined;
    const records = parseTurnJobRecords(row);
    if (!this.safeStoredGroup(row, records)) {
      this.markRecoveryRequired(row.id, 'stored_turn_unreadable');
      return undefined;
    }
    return this.decodeRow(row, records);
  }

  /** The conversation of a ledger run's ended turn. */
  endedTurnChannelByRunId(runId: string): string | undefined {
    const row = this.db.get('SELECT turn_json FROM turn_jobs WHERE run_id = ? AND delivered = 1 LIMIT 1', runId);
    return row ? storedTurn(row.turn_json).channelId : undefined;
  }

  /**
   * The stored versions of one message, by primary key only: its own row,
   * its front-desk takeover's, and its edit rows, delivered ones included
   * while retained, so a late or repeated edit is recognised after its turn
   * ended. A row this release cannot read is left out. Plain reads: edit
   * admission's transaction holds them.
   */
  editVersions(channelId: string, messageTs: string): MessageVersionRow[] {
    const edits = editTurnJobIdRange(channelId, messageTs);
    return this.db.all(
      `SELECT id, turn_json, assignment_json, run_id, execution_authority, delivered, status
       FROM turn_jobs WHERE id = ? OR id = ? OR (id >= ? AND id < ?)
       ORDER BY enqueued_at, rowid`,
      `msg:${channelId}:${messageTs}`,
      `msg:${channelId}:${messageTs}:handoff`,
      edits.from,
      edits.to,
    ).flatMap((row) => {
      try {
        return [{
          id: String(row.id),
          turn: storedTurn(row.turn_json),
          assignment: JSON.parse(String(row.assignment_json)) as ResolvedAssignment,
          ...(typeof row.run_id === 'string' ? { runId: row.run_id } : {}),
          executionAuthority: row.execution_authority as RunExecutionAuthority,
          live: Number(row.delivered) === 0 && row.status !== 'recovery_required',
        }];
      } catch {
        return [];
      }
    });
  }

  /**
   * The message that started the latest turn this Agent was given in one
   * conversation, while its row is retained. A row an older release left
   * without a thread key is not found, and an edit row is an older
   * message's later version, never a new turn.
   */
  latestAgentTurnMessageTs(input: SlackLatestAgentTurnQuery): string | undefined {
    for (const part of [input.workspaceId, input.channelId]) {
      validateBoundedString(part, 'Slack conversation coordinate', 128);
      if (part.includes(':')) throw new Error('Slack conversation coordinate is invalid.');
    }
    validateBoundedString(input.agentId, 'Agent id', 256);
    const conversation = `${input.workspaceId}:${input.channelId}`;
    const row = input.threadTs === undefined
      ? this.db.get(
          `SELECT message_ts AS messageTs FROM turn_jobs
           WHERE thread_key >= ? AND thread_key < ? AND json_extract(assignment_json, '$.agent.id') = ?
             AND NOT ${EDIT_TURN_JOB_ID_SQL}
           ORDER BY enqueued_at DESC, rowid DESC LIMIT 1`,
          `${conversation}:`,
          `${conversation};`,
          input.agentId,
        )
      : this.db.get(
          `SELECT message_ts AS messageTs FROM turn_jobs
           WHERE thread_key = ? AND json_extract(assignment_json, '$.agent.id') = ?
             AND NOT ${EDIT_TURN_JOB_ID_SQL}
           ORDER BY enqueued_at DESC, rowid DESC LIMIT 1`,
          `${conversation}:${validateBoundedString(input.threadTs, 'Thread timestamp', 128)}`,
          input.agentId,
        );
    return typeof row?.messageTs === 'string' ? row.messageTs : undefined;
  }

  /**
   * The text a person typed in one message, while a turn for it is retained.
   * A click's, a reaction's or another Agent's ask's turn carries text the
   * host or that Agent wrote, so it is never one.
   */
  typedSlackMessage(input: SlackMessageQuery): SlackTypedMessage | undefined {
    for (const part of [input.workspaceId, input.channelId]) validateBoundedString(part, 'Slack conversation coordinate', 128);
    if (!validSlackTs(input.messageTs)) throw new Error('Invalid Slack message timestamp');
    const rows = this.db.all(
      `SELECT turn_json FROM turn_jobs
       WHERE message_ts = ? AND json_extract(turn_json, '$.channelId') = ?
         AND json_extract(turn_json, '$.workspaceId') = ?
       ORDER BY rowid`,
      input.messageTs,
      input.channelId,
      input.workspaceId,
    );
    for (const row of rows) {
      const turn = storedTurn(row.turn_json);
      const text = personRequestText(turn);
      if (text === undefined || personRequestTextSource(turn) || turn.source === 'reaction_added') continue;
      return { userId: turn.userId, text };
    }
    return undefined;
  }

  listProposalApprovalTurns(input: SlackProposalApprovalQuery): SlackProposalApprovalTurn[] {
    for (const key of ['proposalId', 'workspaceId', 'channelId', 'threadTs', 'requesterUserId',
      'requesterMembershipId', 'actingAgentId'] as const) validateBoundedString(input[key], key, 256);
    const rows = this.db.all(
      `SELECT id, run_id, status, delivered,
         json_extract(turn_json, '$.managementApprovalProposalId') AS proposalId,
         json_extract(turn_json, '$.workspaceId') AS workspaceId,
         json_extract(turn_json, '$.channelId') AS channelId,
         json_extract(turn_json, '$.threadTs') AS threadTs,
         json_extract(turn_json, '$.userId') AS requesterUserId,
         json_extract(turn_json, '$.actorMembershipId') AS requesterMembershipId,
         json_extract(assignment_json, '$.agent.id') AS actingAgentId,
         json_extract(turn_json, '$.messageTs') AS messageTs
       FROM turn_jobs
       WHERE json_extract(turn_json, '$.managementApprovalProposalId') = ?
         AND json_extract(turn_json, '$.workspaceId') = ?
         AND json_extract(turn_json, '$.channelId') = ?
         AND json_extract(turn_json, '$.threadTs') = ?
         AND json_extract(turn_json, '$.userId') = ?
         AND json_extract(turn_json, '$.actorMembershipId') = ?
         AND json_extract(assignment_json, '$.agent.id') = ?
       ORDER BY enqueued_at DESC, rowid DESC LIMIT 2`,
      input.proposalId, input.workspaceId, input.channelId, input.threadTs,
      input.requesterUserId, input.requesterMembershipId, input.actingAgentId,
    );
    return rows.map((row) => ({
      proposalId: validateBoundedString(row.proposalId, 'Proposal id', 256),
      workspaceId: validateBoundedString(row.workspaceId, 'Workspace id', 256),
      channelId: validateBoundedString(row.channelId, 'Channel id', 256),
      threadTs: validateBoundedString(row.threadTs, 'Thread timestamp', 256),
      requesterUserId: validateBoundedString(row.requesterUserId, 'Requester id', 256),
      requesterMembershipId: validateBoundedString(row.requesterMembershipId, 'Membership id', 256),
      actingAgentId: validateBoundedString(row.actingAgentId, 'Acting Agent id', 256),
      turnJobId: validateBoundedString(row.id, 'Turn id', 256),
      runId: row.run_id == null ? null : validateBoundedString(row.run_id, 'Run id', 256),
      messageTs: validateBoundedString(row.messageTs, 'Message timestamp', 256),
      status: validateBoundedString(row.status, 'Turn status', 256),
      delivered: row.delivered === 1,
    }));
  }

  private verifyEngineGroup(id: string, plan: RuntimePlanV2): void {
    if (plan.runtimeModelRoute?.source !== 'native_engine') return;
    const row = this.db.get('SELECT turn_json, assignment_json FROM turn_jobs WHERE id = ?', id);
    const assignment = row && JSON.parse(String(row.assignment_json)) as ResolvedAssignment;
    const payer = assignment && storedPayer(this.db, assignment);
    const turn = row && storedTurn(row.turn_json);
    if (!row || !turn || !payer ||
        !permitsPlan(payer, plan, turn) ||
        !this.permitsPaidJob({ id, turn, assignment }, payer)) {
      throw new Error('Unverified engine turn contributors.');
    }
  }

  /** First successful write owns the plan and target for every later retry. */
  freezeRuntimePlan(id: string, candidate: RuntimePlanV2): FrozenRuntimePlanDecision {
    const plan = parseRuntimePlanV2(candidate);
    return this.db.transaction(() => {
      const current = this.getFrozenRuntimePlan(id);
      this.verifyEngineGroup(id, current?.runtimePlan ?? plan);
      if (current) return current;
      const instanceId = deriveRuntimePlanInstanceId(plan);
      this.objects?.recordAgentInstance('slack_agent', instanceId);
      const updated = this.db.run(
        `UPDATE turn_jobs
         SET runtime_plan_json = ?, agent_instance_id = ?
         WHERE id = ? AND runtime_plan_json IS NULL`,
        JSON.stringify(plan),
        instanceId,
        id,
      );
      if (updated.changes !== 1) {
        const winner = this.getFrozenRuntimePlan(id);
        if (winner) return winner;
        throw new Error('TurnJob is unavailable for RuntimePlanV2 freeze.');
      }
      this.decideStartFoldRoles(id, runtimePlanUsesPersonalAccess(plan));
      return { runtimePlan: plan, instanceId };
    });
  }

  getFrozenRuntimePlan(id: string): FrozenRuntimePlanDecision | undefined {
    const row = this.db.get(
      `SELECT runtime_plan_json, agent_instance_id
       FROM turn_jobs WHERE id = ?`,
      id,
    );
    if (!row?.runtime_plan_json) return undefined;
    const runtimePlan = parseRuntimePlanV2(JSON.parse(String(row.runtime_plan_json)));
    const instanceId = validateOpaqueAgentId(row.agent_instance_id, 'instance id');
    return {
      runtimePlan,
      instanceId,
    };
  }

  /** Read this actor's admitted context while the conversation binding is live. */
  getBoundRuntimePlan(continuityKey: string, beforeMessageTs: string, actorMembershipId: string, agentId: string): RuntimePlanV2 | undefined {
    const binding = this.getAgentBinding(continuityKey);
    if (!binding) return undefined;
    if (!/^\d+\.\d+$/.test(beforeMessageTs)) throw new Error('Invalid Slack message timestamp');
    const row = this.db.get(
      `SELECT runtime_plan_json FROM turn_jobs
       WHERE runtime_plan_json IS NOT NULL AND dispatch_receipt_json IS NOT NULL
         AND json_extract(runtime_plan_json, '$.conversation.continuityKey') = ?
         AND json_extract(runtime_plan_json, '$.actorMembershipId') = ?
         AND json_extract(runtime_plan_json, '$.agentId') = ?
         AND CAST(json_extract(turn_json, '$.messageTs') AS REAL) < CAST(? AS REAL)
       ORDER BY CAST(json_extract(turn_json, '$.messageTs') AS REAL) DESC LIMIT 1`,
      continuityKey, actorMembershipId, agentId, beforeMessageTs,
    );
    if (!row?.runtime_plan_json) return undefined;
    let plan: RuntimePlanV2;
    try {
      plan = parseRuntimePlanV2(JSON.parse(String(row.runtime_plan_json)));
    } catch {
      // A plan this release cannot read (a newer release's, after a
      // rollback) only loses the thread's carried context: the turn picks
      // its connections afresh instead of failing.
      console.warn('[chickpea] a thread\'s previous runtime plan is unreadable; continuing without it');
      return undefined;
    }
    return plan.conversation.continuityKey === continuityKey ? plan : undefined;
  }

  /**
   * The thread instance's previous turn, when this turn continues it: the
   * conversation is pinned to `instanceId` and that instance already admitted
   * an earlier turn. Its request time (turnRequestTs: an edit row's edit,
   * else its message) is the watermark below which the transcript already
   * holds the Slack context. Undefined means the dispatch starts a
   * transcript (a new thread, an ownership transfer, or a rotation).
   */
  getThreadContinuation(
    continuityKey: string,
    instanceId: string,
    beforeMessageTs: string,
  ): SlackThreadContinuation | undefined {
    validateOpaqueAgentId(instanceId, 'instance id');
    if (!/^\d+\.\d+$/.test(beforeMessageTs)) throw new Error('Invalid Slack message timestamp');
    const binding = this.getAgentBinding(continuityKey);
    if (!binding || binding.instanceId !== instanceId) return undefined;
    const row = this.db.get(
      `SELECT id, thread_key, runtime_plan_json, ${TURN_REQUEST_TS} AS request_ts,
         json_extract(turn_json, '$.userId') AS user_id
       FROM turn_jobs
       WHERE agent_instance_id = ? AND runtime_plan_json IS NOT NULL
         AND dispatch_receipt_json IS NOT NULL
         AND CAST(${TURN_REQUEST_TS} AS REAL) < CAST(? AS REAL)
       ORDER BY CAST(${TURN_REQUEST_TS} AS REAL) DESC LIMIT 1`,
      instanceId,
      beforeMessageTs,
    );
    if (!row?.runtime_plan_json || typeof row.request_ts !== 'string') return undefined;
    // The previous run read its follow-ups too: the transcript holds them.
    const previous: SlackThreadContinuation = {
      messageTs: typeof row.thread_key === 'string'
        ? this.newestRead(row.thread_key, String(row.id), row.request_ts)
        : row.request_ts,
      ...(typeof row.user_id === 'string' ? { slackUserId: row.user_id } : {}),
    };
    try {
      return { ...previous, runtimePlan: parseRuntimePlanV2(JSON.parse(String(row.runtime_plan_json))) };
    } catch {
      // Unreadable after a rollback: the transcript is still there, only the
      // narration of what changed is lost.
      return previous;
    }
  }

  /** Node's durable copy of a staged turn input; the first write wins. */
  stageTurnInput(json: string): void {
    const input = parseSlackTurnInput(json);
    this.db.run(
      `INSERT INTO slack_turn_inputs (turn_job_id, input_json, staged_at) VALUES (?, ?, ?)
       ON CONFLICT(turn_job_id) DO NOTHING`,
      input.turnJobId,
      json,
      this.now(),
    );
  }

  readTurnInputJson(turnJobId: string): string | undefined {
    const row = this.db.get(
      'SELECT input_json FROM slack_turn_inputs WHERE turn_job_id = ?',
      turnJobId,
    );
    return typeof row?.input_json === 'string' ? row.input_json : undefined;
  }

  /**
   * Freeze the exact Flue admission before crossing the dispatch boundary.
   * A retry always receives the byte-equivalent envelope, including its
   * create/continue condition and idempotency key.
   */
  prepareFlueDispatch(
    id: string,
    message: string,
    observation: FlueTurnObservationV1,
    threadImages?: readonly ThreadImageRecord[],
    admittedListIds?: readonly string[],
    turnEnvelope?: TurnEnvelopeV1,
    threadFileIds?: readonly string[],
    /** Mount the change tools in the turn's first request; frozen with the envelope like every attribute. */
    workspaceChangeTools?: boolean,
  ): FlueDispatchEnvelopeV1 {
    if (typeof message !== 'string' || message.length === 0) {
      throw new Error('Flue dispatch message must be non-empty.');
    }
    validateFlueObservation(observation);
    const existing = this.getDispatchEnvelope(id);
    if (existing) {
      const plan = this.getFrozenRuntimePlan(id)?.runtimePlan;
      if (plan) this.verifyEngineGroup(id, plan);
      if (existing.message.body !== message) {
        this.markRecoveryRequired(id, 'flue_dispatch_payload_conflict');
        throw new Error('Flue dispatch payload conflicts with the durable checkpoint.');
      }
      return existing;
    }
    return this.db.transaction(() => {
      // A stopped row, or one a stop holds, never dispatches: Flue's abort()
      // does not cover a dispatch that arrives after it (KTD2).
      // A follow-up another run took is answered by that run, never by its own.
      const records = this.db.get(
        'SELECT stop_json, fold_json, thread_key, turn_json FROM turn_jobs WHERE id = ?', id,
      );
      const stop = this.effectiveStop(parseTurnStopRecord(records?.stop_json));
      if (stop?.role === 'stopped' || stop?.role === 'held') throw new TurnJobStopRefusal();
      if (holdsFold(this.effectiveFold(parseTurnFoldRecord(records?.fold_json)))) {
        throw new TurnJobStopRefusal();
      }
      const decision = this.getFrozenRuntimePlan(id);
      if (!decision) {
        throw new Error('RuntimePlanV2 must be frozen before Flue dispatch.');
      }
      this.verifyEngineGroup(id, decision.runtimePlan);
      const binding = this.readAgentBinding(decision.runtimePlan.conversation.continuityKey);
      const continuing = binding?.instanceId === decision.instanceId ? binding : undefined;
      if (!records?.turn_json) throw new Error('TurnJob is unavailable for Flue dispatch.');
      const turn = storedTurn(records.turn_json);
      const signalThreadTs = decision.runtimePlan.conversation.threadTs;
      const signalThreadMatchesTurn = signalThreadTs === turn.threadTs ||
        signalThreadTs === turn.sessionThreadTs;
      if (
        turn.workspaceId !== decision.runtimePlan.conversation.workspaceId ||
        turn.channelId !== decision.runtimePlan.conversation.channelId ||
        !signalThreadMatchesTurn
      ) {
        throw new Error('Slack signal coordinates do not match RuntimePlanV2.');
      }
      // Host-collected images reach the Agent object only through this
      // bounded attribute: on Cloudflare the turn and the Agent run in
      // different Durable Objects.
      const serializedThreadImages = serializeThreadImageRecords(threadImages);
      const serializedThreadFileIds = serializeThreadFileIds(threadFileIds);
      const serializedAdmittedListIds = serializeAdmittedSlackListIds(admittedListIds);
      const personText = personRequestText(turn);
      const members = typeof records?.thread_key === 'string'
        ? this.foldMembers(records.thread_key, id)
          .filter(({ record }) => record.cycle === 0).map(({ message }) => message)
        : [];
      const requesterText = personText === undefined || members.length === 0
        ? personText
        : foldedRequestText({ userId: turn.userId, text: personText }, members);
      const requesterTextSource = personRequestTextSource(turn);
      const envelope: FlueDispatchEnvelopeV1 = {
        schemaVersion: 2,
        agentName: 'chickpea-slack-v2',
        instanceId: decision.instanceId,
        uid: continuing?.uid ?? null,
        ...(continuing?.fileRepairRequested === undefined ? {} : { fileRepairRequested: continuing.fileRepairRequested }),
        ...(continuing?.workspaceChangeToolsKept === undefined ? {}
          : { workspaceChangeToolsKept: continuing.workspaceChangeToolsKept }),
        message: {
          kind: 'signal',
          type: 'slack.message',
          body: message,
          tagName: 'slack_message',
          attributes: {
            workspaceId: turn.workspaceId,
            channelId: turn.channelId,
            threadTs: signalThreadTs,
            conversationKind: slackConversationKind(turn),
            slackUserId: turn.userId,
            eventId: turn.eventId,
            messageTs: turn.messageTs,
            turnJobId: id,
            ...(requesterText === undefined ? {} : { requesterText: requesterText.slice(0, 40_000) }),
            ...(requesterTextSource ? { requesterTextSource } : {}),
            ...(turn.requesterTimezone ? { requesterTimezone: turn.requesterTimezone } : {}),
            ...(turn.attachments?.length
              ? { attachmentFileIds: turn.attachments.map(({ fileId }) => fileId).join(',') }
              : {}),
            ...(serializedThreadImages ? { threadImages: serializedThreadImages } : {}),
            ...(serializedThreadFileIds ? { threadFileIds: serializedThreadFileIds } : {}),
            ...(serializedAdmittedListIds ? { admittedListIds: serializedAdmittedListIds } : {}),
            ...(workspaceChangeTools === true ? { workspaceChangeTools: 'mounted' as const } : {}),
            ...((turn.attachmentIntake || turn.attachments?.length)
              ? {
                  attachmentIntakeStatus: turn.attachmentIntake?.status ?? 'ok',
                  attachmentCount: String(turn.attachmentIntake?.count ?? turn.attachments?.length ?? 0),
                }
              : {}),
          },
        },
        ...(continuing ? {} : { initialData: decision.runtimePlan }),
        idempotencyKey: id,
        ...(!continuing && binding
          ? { previousBinding: { instanceId: binding.instanceId, uid: binding.uid } }
          : {}),
      };
      parseFlueDispatchEnvelope(envelope);
      // Frozen with the first dispatch, like the envelope itself: a retry
      // reuses both, so the Agent sees the same settings on every attempt.
      const frozenTurnEnvelope = turnEnvelope ? parseTurnEnvelope(turnEnvelope) : undefined;
      const startedAt = this.now();
      const updated = this.db.run(
        `UPDATE turn_jobs
         SET dispatch_envelope_json = ?, dispatch_started_at = ?, observation_json = ?,
           turn_envelope_json = ?
         WHERE id = ? AND dispatch_envelope_json IS NULL`,
        JSON.stringify(envelope),
        startedAt,
        JSON.stringify(observation),
        frozenTurnEnvelope ? JSON.stringify(frozenTurnEnvelope) : null,
        id,
      );
      if (updated.changes !== 1) {
        const winner = this.getDispatchEnvelope(id);
        if (winner) return winner;
        throw new Error('TurnJob is unavailable for Flue dispatch.');
      }
      if (decision.runtimePlan.runtimeModelRoute?.source === 'native_engine') {
        envelope.engineBounds = engineBounds(startedAt);
      }
      // Invalidate the previous answer before dispatch, including a lost receipt.
      if (continuing) this.pointMirror(continuing, id);
      // Only an original Slack root inside job retention can rule out a
      // purged predecessor. The winning create alone gets this transient fact.
      if (!binding && records.thread_key && signalThreadTs === turn.threadTs && turn.threadTs === turn.messageTs &&
          validSlackTs(turn.messageTs) && !turn.edit && !turn.agentAsk && !turn.frontDesk && !turn.setupWake && !turn.uiResponse &&
          ['app_mention', 'agent_mention', 'dm_message'].includes(turn.source)) {
        const root = slackTimestampUnits(turn.messageTs);
        const plan = decision.runtimePlan;
        if (root && root <= BigInt(startedAt) * 1000n && root > BigInt(startedAt - TURN_JOB_TTL_MS) * 1000n) {
          const first = this.db.get(`SELECT j.assignment_json FROM turn_jobs j WHERE j.id = ?
            AND NOT EXISTS (SELECT 1 FROM turn_jobs p WHERE p.agent_instance_id = j.agent_instance_id
              AND p.id != j.id AND p.dispatch_started_at IS NOT NULL)
            AND NOT EXISTS (SELECT 1 FROM turn_jobs p WHERE p.thread_key = j.thread_key
              AND p.rowid < j.rowid AND json_extract(p.assignment_json, '$.agentId') = ?)`, id, plan.agentId);
          const owner = first && JSON.parse(String(first.assignment_json)) as ResolvedAssignment;
          if (owner?.runtimeContract === 'chickpea-v1' && owner.agentId === plan.agentId && owner.agent.id === plan.agentId &&
              records.thread_key === turnStopThreadKey(turn, owner) &&
              deriveSlackTurnInstanceId(turn, owner, plan.installation) === decision.instanceId) {
            return { ...envelope, freshInstance: true };
          }
        }
      }
      return envelope;
    });
  }

  private pointMirror(binding: SlackAgentBinding, id: string, receipt = false) {
    this.db.run(`UPDATE slack_agent_bindings SET mirror_job_id = ?
      WHERE continuity_key = ? AND instance_id = ? AND uid = ?
        ${receipt ? 'AND mirror_job_id IS NULL' : ''}`,
    id, binding.continuityKey, binding.instanceId, binding.uid);
  }

  /** The settings envelope frozen with this turn's dispatch, if one was. */
  getTurnEnvelope(id: string): TurnEnvelopeV1 | undefined {
    const row = this.db.get('SELECT turn_envelope_json FROM turn_jobs WHERE id = ?', id);
    return row?.turn_envelope_json
      ? parseTurnEnvelope(JSON.parse(String(row.turn_envelope_json)))
      : undefined;
  }

  getDispatchEnvelope(id: string): FlueDispatchEnvelopeV1 | undefined {
    const row = this.db.get(
      'SELECT dispatch_envelope_json FROM turn_jobs WHERE id = ?',
      id,
    );
    return row?.dispatch_envelope_json
      ? parseFlueDispatchEnvelope(JSON.parse(String(row.dispatch_envelope_json)))
      : undefined;
  }

  /**
   * A create-only send can prove that the deterministic instance already
   * exists and return its uid without admitting any work. Persist that
   * confirmed incarnation before retrying as a continue-only send.
   */
  reconcileFlueExistingInstance(id: string, uid: string): FlueDispatchEnvelopeV1 {
    validateBoundedString(uid, 'Flue instance uid', 200);
    const row = this.db.get(
      'SELECT dispatch_envelope_json FROM turn_jobs WHERE id = ?',
      id,
    );
    const existingJson = row?.dispatch_envelope_json
      ? String(row.dispatch_envelope_json)
      : undefined;
    if (!existingJson) throw new Error('Flue dispatch envelope is unavailable.');
    const existing = parseFlueDispatchEnvelope(JSON.parse(existingJson));
    if (existing.uid === uid && existing.initialData === undefined) return existing;
    if (existing.uid !== null || existing.initialData === undefined) {
      this.markRecoveryRequired(id, 'flue_existing_instance_reconciliation_conflict');
      throw new Error('Flue existing-instance reconciliation conflicts with the checkpoint.');
    }

    const { initialData: _creationData, ...rest } = existing;
    const reconciled = parseFlueDispatchEnvelope({ ...rest, uid });
    const updated = this.db.run(
      `UPDATE turn_jobs SET dispatch_envelope_json = ?
       WHERE id = ? AND dispatch_envelope_json = ?
         AND dispatch_receipt_json IS NULL AND flue_settlement_json IS NULL`,
      JSON.stringify(reconciled),
      id,
      existingJson,
    );
    if (updated.changes === 1) return reconciled;
    const winner = this.getDispatchEnvelope(id);
    if (winner && sameJson(winner, reconciled)) return winner;
    this.markRecoveryRequired(id, 'flue_existing_instance_reconciliation_conflict');
    throw new Error('Flue existing-instance reconciliation lost its compare-and-set race.');
  }

  /** Persist admission before any read begins and pin the contacted incarnation. */
  recordFlueReceipt(id: string, value: FlueDispatchReceiptV1): FlueDispatchReceiptV1 {
    const receipt = parseFlueDispatchReceipt(value);
    const envelope = this.getDispatchEnvelope(id);
    if (!envelope) throw new Error('Flue dispatch envelope is unavailable.');
    const current = this.getFlueReceipt(id);
    if (current) {
      if (!sameJson(current, receipt)) {
        this.markRecoveryRequired(id, 'flue_receipt_conflict');
        throw new Error('Flue dispatch receipt conflicts with the durable checkpoint.');
      }
      return current;
    }
    const updated = this.db.run(
      `UPDATE turn_jobs
       SET dispatch_receipt_json = ?, submission_id = ?
       WHERE id = ? AND dispatch_receipt_json IS NULL`,
      JSON.stringify(receipt),
      receipt.submissionId,
      id,
    );
    const persisted = updated.changes === 1 ? receipt : this.getFlueReceipt(id);
    if (!persisted || !sameJson(persisted, receipt)) {
      this.markRecoveryRequired(id, 'flue_receipt_conflict');
      throw new Error('Flue dispatch receipt could not be checkpointed.');
    }
    try {
      this.pinReceiptBinding(envelope, persisted);
    } catch (error) {
      this.markRecoveryRequired(id, 'flue_binding_reconciliation_required');
      throw error;
    }
    return persisted;
  }

  getFlueReceipt(id: string): FlueDispatchReceiptV1 | undefined {
    const row = this.db.get(
      'SELECT dispatch_receipt_json FROM turn_jobs WHERE id = ?',
      id,
    );
    return row?.dispatch_receipt_json
      ? parseFlueDispatchReceipt(JSON.parse(String(row.dispatch_receipt_json)))
      : undefined;
  }

  recordFlueSettlement(
    id: string,
    value: FlueSettlementCheckpointV1,
  ): FlueSettlementCheckpointV1 {
    const settlement = parseFlueSettlement(value);
    const current = this.getFlueSettlement(id);
    if (current) {
      if (!sameJson(current, settlement)) {
        this.markRecoveryRequired(id, 'flue_settlement_conflict');
        throw new Error('Flue settlement conflicts with the durable checkpoint.');
      }
      return current;
    }
    if (!this.getFlueReceipt(id)) {
      throw new Error('Flue receipt must be checkpointed before settlement.');
    }
    const updated = this.db.run(
      `UPDATE turn_jobs SET flue_settlement_json = ?
       WHERE id = ? AND flue_settlement_json IS NULL`,
      JSON.stringify(settlement),
      id,
    );
    const persisted = updated.changes === 1 ? settlement : this.getFlueSettlement(id);
    if (!persisted || !sameJson(persisted, settlement)) {
      this.markRecoveryRequired(id, 'flue_settlement_conflict');
      throw new Error('Flue settlement could not be checkpointed.');
    }
    return persisted;
  }

  getFlueSettlement(id: string): FlueSettlementCheckpointV1 | undefined {
    const row = this.db.get(
      'SELECT flue_settlement_json FROM turn_jobs WHERE id = ?',
      id,
    );
    return row?.flue_settlement_json
      ? parseFlueSettlement(JSON.parse(String(row.flue_settlement_json)))
      : undefined;
  }

  /**
   * Resolve framework observations without a model-visible carrier. Exact
   * receipt matches win; before receipt persistence only one dispatch-started
   * row for the instance may be adopted. Delivered and ambiguous rows vanish.
   */
  matchFlueObservation(
    instanceId: string,
    submissionId?: string,
    withFunding = false,
  ): FlueObservationTarget | undefined {
    validateOpaqueAgentId(instanceId, 'instance id');
    if (submissionId !== undefined) validateBoundedString(submissionId, 'submission id', 200);
    const projection = withFunding ? "id, observation_json, json_extract(assignment_json, '$.agentId') AS agent" : 'id, observation_json';
    const exact = submissionId
      ? this.db.all(
          `SELECT ${projection} FROM turn_jobs
           WHERE delivered = 0 AND agent_instance_id = ? AND submission_id = ?
           LIMIT 2`,
          instanceId,
          submissionId,
        )
      : [];
    if (
      submissionId &&
      exact.length === 0 &&
      this.db.get('SELECT 1 AS known FROM turn_jobs WHERE submission_id = ? LIMIT 1', submissionId)
    ) {
      // A late event for a delivered/terminal row must never fall through and
      // attach to a newer receiptless turn on the same conversation.
      return undefined;
    }
    const candidates = exact.length > 0
      ? exact
      : this.db.all(
          `SELECT ${projection} FROM turn_jobs
           WHERE delivered = 0 AND agent_instance_id = ?
             AND dispatch_started_at IS NOT NULL AND submission_id IS NULL
           ORDER BY dispatch_started_at LIMIT 2`,
          instanceId,
        );
    if (candidates.length !== 1) return undefined;
    const row = candidates[0]!;
    if (!row.observation_json) return undefined;
    const observation = parseFlueObservation(JSON.parse(String(row.observation_json)));
    const agentId = row.agent;
    const value = typeof agentId === 'string' ? queueFunding(this.db, agentId) : undefined;
    return {
      ...(typeof agentId === 'string' && value ? { agentFunding: { agentId, value } } : {}),
      ...observation,
      turnJobId: String(row.id),
      instanceId,
      ...(submissionId ? { submissionId } : {}),
    };
  }

  markRecoveryRequired(id: string, reason: string): void {
    validateBoundedString(reason, 'recovery reason', 120);
    const updated = this.db.run(
      `UPDATE turn_jobs SET status = 'recovery_required', recovery_reason = ?
       WHERE id = ? AND delivered = 0`,
      reason,
      id,
    );
    if (updated.changes === 1) {
      console.error('[chickpea] TurnJob requires operator reconciliation', JSON.stringify({
        reason: LOGGABLE_TURN_RECOVERY_REASONS.has(reason) ? reason : 'unclassified',
      }));
      this.releaseStop(id);
    }
  }

  /**
   * Pin a successful Flue incarnation. Revisions use explicit compare-and-set
   * so an older in-flight turn cannot overwrite a newer conversation binding.
   */
  pinAgentBinding(
    input: SlackAgentBinding,
    expected?: SlackAgentBindingExpectation,
  ): SlackAgentBinding {
    validateAgentBinding(input);
    if (expected) validateAgentBindingExpectation(expected);
    this.purgeExpired();
    return this.db.transaction(() => {
      const current = this.readAgentBinding(input.continuityKey);
      if (!current) {
        if (expected) {
          throw new Error('Slack agent binding compare-and-set target is missing.');
        }
        this.db.run(
          `INSERT INTO slack_agent_bindings (continuity_key, instance_id, uid, updated_at)
           VALUES (?, ?, ?, ?)`,
          input.continuityKey,
          input.instanceId,
          input.uid,
          input.updatedAt,
        );
        return input;
      }
      if (current.instanceId === input.instanceId) {
        if (current.uid !== input.uid) {
          throw new Error('Slack agent binding has a conflicting uid for this instance.');
        }
        this.db.run(
          'UPDATE slack_agent_bindings SET updated_at = ? WHERE continuity_key = ?',
          Math.max(current.updatedAt, input.updatedAt),
          input.continuityKey,
        );
        return this.readAgentBinding(input.continuityKey)!;
      }
      if (
        !expected ||
        current.instanceId !== expected.instanceId ||
        current.uid !== expected.uid
      ) {
        throw new Error('Slack agent binding rotation requires a matching compare-and-set value.');
      }
      this.db.run(
        `UPDATE slack_agent_bindings
         SET instance_id = ?, uid = ?, updated_at = ?, mirror_job_id = NULL
         WHERE continuity_key = ?`,
        input.instanceId,
        input.uid,
        input.updatedAt,
        input.continuityKey,
      );
      return input;
    });
  }

  getAgentBinding(continuityKey: string): SlackAgentBinding | undefined {
    validateOpaqueAgentId(continuityKey, 'continuity key');
    this.purgeExpired();
    return this.readAgentBinding(continuityKey);
  }

  private readAgentBinding(continuityKey: string): SlackAgentBinding | undefined {
    const row = this.db.get(
      `SELECT b.*, json_type(j.flue_settlement_json, '$.fileRepairRequested') AS repair,
         json_type(j.flue_settlement_json, '$.workspaceChangeToolsKept') AS kept
       FROM slack_agent_bindings b LEFT JOIN turn_jobs j ON j.id = b.mirror_job_id
         AND j.agent_instance_id = b.instance_id AND json_extract(j.dispatch_receipt_json, '$.uid') = b.uid
         AND j.stop_json IS NULL AND json_extract(j.flue_settlement_json, '$.outcome') = 'completed'
         AND NOT EXISTS (SELECT 1 FROM turn_jobs newer WHERE newer.agent_instance_id = b.instance_id
           AND newer.id != j.id AND newer.dispatch_started_at >= j.dispatch_started_at)
       WHERE b.continuity_key = ?`,
      continuityKey,
    );
    return row
      ? {
          ...(row.repair === 'true' || row.repair === 'false' ? { fileRepairRequested: row.repair === 'true' } : {}),
          ...(row.kept === 'true' || row.kept === 'false' ? { workspaceChangeToolsKept: row.kept === 'true' } : {}),
          continuityKey: String(row.continuity_key),
          instanceId: String(row.instance_id),
          uid: String(row.uid),
          updatedAt: Number(row.updated_at),
        }
      : undefined;
  }

  private pinReceiptBinding(
    envelope: FlueDispatchEnvelopeV1,
    receipt: FlueDispatchReceiptV1,
  ): void {
    if (typeof envelope.uid === 'string' && receipt.uid !== envelope.uid) {
      throw new Error('Flue continued a different agent incarnation.');
    }
    const plan = envelope.initialData ?? this.getFrozenRuntimePlan(envelope.idempotencyKey)?.runtimePlan;
    if (!plan) throw new Error('RuntimePlanV2 is unavailable for Flue binding.');
    const binding = this.pinAgentBinding(
      {
        continuityKey: plan.conversation.continuityKey,
        instanceId: envelope.instanceId,
        uid: receipt.uid,
        updatedAt: this.now(),
      },
      envelope.previousBinding,
    );
    // Only seed an empty pointer. Recovery can receipt a much older job.
    this.pointMirror(binding, envelope.idempotencyKey, true);
  }

  /**
   * When this store's newest person's turn row was enqueued: an Agent's ask
   * and a setup wake are the host's own turns and do not count, as in
   * TagStateStore.admitSlackTurn. Undefined with no such row. One scan of a
   * table retention keeps small, read once per instance (TagStateStore keeps
   * the answer in memory).
   */
  newestEnqueuedAt(): number | undefined {
    const row = this.db.get(
      `SELECT MAX(enqueued_at) AS newest FROM turn_jobs
       WHERE json_extract(turn_json, '$.agentAsk') IS NULL
         AND json_extract(turn_json, '$.setupWake') IS NULL`,
    );
    return row?.newest == null ? undefined : Number(row.newest);
  }

  /** Whether the row is a person's turn, as newestEnqueuedAt counts one. */
  isPersonTurn(id: string): boolean {
    return this.db.get(
      `SELECT 1 AS person FROM turn_jobs
       WHERE id = ?
         AND json_extract(turn_json, '$.agentAsk') IS NULL
         AND json_extract(turn_json, '$.setupWake') IS NULL`,
      id,
    ) !== undefined;
  }

  /** Pending rows the state store's alarm owns; runner rows wake their runner. */
  hasPending(executionAuthority: RunExecutionAuthority = 'legacy'): boolean {
    return this.db.get(
      `SELECT 1 AS pending FROM turn_jobs
       WHERE ${PENDING_ROW} AND execution_authority = ? AND executor = 'alarm' LIMIT 1`,
      executionAuthority,
    ) !== undefined;
  }

  runtimeDrainCounts(): SlackRuntimeDrainCounts {
    const pending = (executionAuthority: RunExecutionAuthority): number => Number(
      this.db.get(
        `SELECT COUNT(*) AS count FROM turn_jobs
         WHERE delivered = 0 AND execution_authority = ? AND ${NOT_OPERATOR_CANCELLED}`,
        executionAuthority,
      )?.count ?? 0,
    );
    return {
      pendingLegacyTurnJobs: pending('legacy'),
      pendingLedgerTurnJobs: pending('ledger'),
      pendingSlackInteractionCleanups: Number(
        this.db.get(
          `SELECT COUNT(*) AS count FROM turn_jobs
           WHERE delivered = 1 AND progress_json LIKE '%"cleanup":"pending"%'`,
        )?.count ?? 0,
      ),
      recoveryRequiredTurnJobs: Number(
        this.db.get(
          `SELECT COUNT(*) AS count FROM turn_jobs
           WHERE delivered = 0 AND status = 'recovery_required' AND ${NOT_OPERATOR_CANCELLED}`,
        )?.count ?? 0,
      ),
    };
  }

  listRecoveryRequired(limit = 50): SlackTurnRecoveryItem[] {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw new Error('Turn recovery limit must be between 1 and 100.');
    }
    return this.db.all(
      `SELECT id, execution_authority, recovery_reason, enqueued_at
       FROM turn_jobs
       WHERE delivered = 0 AND status = 'recovery_required' AND ${NOT_OPERATOR_CANCELLED}
       ORDER BY enqueued_at ASC, id ASC LIMIT ?`,
      limit,
    ).map((row) => ({
      id: String(row.id),
      executionAuthority: row.execution_authority as 'legacy' | 'ledger',
      reason: String(row.recovery_reason ?? 'operator_reconciliation_required'),
      enqueuedAt: Number(row.enqueued_at),
    }));
  }

  /**
   * Re-open only compatibility turns whose operator-recovery condition was the
   * workspace Slack installation becoming unavailable. Reconnect proves fresh
   * credentials before calling this method; immutable dispatch/settlement
   * checkpoints and the attempt counter stay intact so the relay reattaches
   * instead of paying for a second model run. Ledger-owned turns keep their
   * Work recovery boundary until a coordinated Run + Turn recovery API exists.
   * Installation preflight can fail before attempt one. Keep the reason on
   * undispatched Slack retries until assignRunner, even across repeated
   * reconnects or an executor switch. Web stop delivery uses its own rule
   * for recoveryReason, so leave web rows unchanged.
   */
  retrySlackInstallationRecovery(workspaceId: string): number {
    validateBoundedString(workspaceId, 'Slack workspace id', 160);
    return this.db.run(
      `UPDATE turn_jobs
       SET status = 'pending', executor = 'alarm',
           recovery_reason = CASE WHEN dispatch_started_at IS NULL
             AND NOT ${webConversationIdSql("json_extract(turn_json, '$.channelId')")} THEN recovery_reason END
       WHERE delivered = 0
         AND status = 'recovery_required'
         AND recovery_reason = 'slack_installation_unavailable'
         AND execution_authority = 'legacy'
         AND json_extract(turn_json, '$.workspaceId') = ?`,
      workspaceId,
    ).changes;
  }

  /**
   * An operator stops every turn not yet delivered, as after restoring an
   * installation's objects, so no message is answered twice: each is parked
   * as `recovery_required` (`operator_cancelled`), which no executor runs or
   * delivers again and the Owner's recovery list and drain counts leave out,
   * and its owed stop notice is dropped. Returns how many were parked; the
   * Flue instances of every cancelled turn whose dispatch is admitted and
   * unsettled, for the caller to abort (at most `limit`; a repeat returns the
   * same ones until they settle); and how many such turns cannot be stopped
   * because their stored dispatch does not read. Safe to repeat.
   */
  cancelPendingWork(limit = 100): { turns: number; dispatched: SlackThreadAgentTarget[]; unreadable: number } {
    const turns = this.db.run(
      `UPDATE turn_jobs
       SET status = 'recovery_required', recovery_reason = '${OPERATOR_CANCELLED}', stop_notice_at = NULL
       WHERE ${PENDING_ROW}`,
    ).changes;
    let unreadable = 0;
    const dispatched = this.db.all(
      `SELECT id FROM turn_jobs
       WHERE delivered = 0 AND status = 'recovery_required' AND recovery_reason = '${OPERATOR_CANCELLED}'
         AND dispatch_receipt_json IS NOT NULL AND flue_settlement_json IS NULL
       ORDER BY enqueued_at, id LIMIT ?`,
      limit,
    ).flatMap((row): SlackThreadAgentTarget[] => {
      const id = String(row.id);
      try {
        const envelope = this.getDispatchEnvelope(id);
        const uid = this.getFlueReceipt(id)?.uid ?? envelope?.uid;
        if (envelope) return [{ instanceId: envelope.instanceId, ...(uid ? { uid } : {}) }];
      } catch {
        // Counted below.
      }
      // A dispatched turn whose stored dispatch cannot name its instance cannot be stopped.
      unreadable += 1;
      return [];
    });
    return { turns, dispatched, unreadable };
  }

  /** Explicit operator terminalization; retained claims continue to dedupe. */
  resolveRecoveryRequired(id: string): boolean {
    validateBoundedString(id, 'TurnJob id', 200);
    return this.db.transaction(() => {
      const current = this.db.get(
        `SELECT 1 AS present FROM turn_jobs
         WHERE id = ? AND delivered = 0 AND status = 'recovery_required'`,
        id,
      );
      if (!current) return false;
      this.recordTerminalStatus(id, 'error');
      return this.db.run(
        `UPDATE turn_jobs SET delivered = 1, status = 'error'
         WHERE id = ? AND delivered = 0 AND status = 'recovery_required'`,
        id,
      ).changes === 1;
    });
  }

  /** Record that an attempt is being made (before running the turn). */
  recordAttempt(id: string, attempts: number): void {
    this.db.run('UPDATE turn_jobs SET attempts = ? WHERE id = ?', attempts, id);
  }

  getProgress(id: string): TurnProgress | undefined {
    const row = this.db.get('SELECT progress_json FROM turn_jobs WHERE id = ?', id) as
      | { progress_json: string }
      | undefined;
    return row ? parseTurnProgress(row.progress_json) : undefined;
  }

  /**
   * Preserve the first successful PR marker. A retry or duplicate API response
   * may report the same operation again, but it must never replace the durable
   * result that the next alarm attempt will replay.
   */
  recordPullRequest(
    id: string,
    pullRequest: TurnPullRequestProgress,
  ): TurnProgress | undefined {
    return this.db.transaction(() => {
      const current = this.getProgress(id);
      if (!current || current.pullRequest) return current;
      const progress: TurnProgress = { ...current, pullRequest };
      this.db.run(
        'UPDATE turn_jobs SET progress_json = ? WHERE id = ?',
        JSON.stringify(progress),
        id,
      );
      return progress;
    });
  }

  /** Durable denominator state for fail-open usage persistence. */
  recordUsagePersistence(id: string, event: UsagePersistenceEvent): TurnProgress | undefined {
    return this.db.transaction(() => {
      const current = this.getProgress(id);
      if (!current) return undefined;
      const usageTelemetry = {
        ...(current.usageTelemetry?.executionId === event.executionId
          ? current.usageTelemetry
          : { executionId: event.executionId }),
        [event.phase]: event.outcome,
      };
      const progress: TurnProgress = { ...current, usageTelemetry };
      this.db.run(
        'UPDATE turn_jobs SET progress_json = ? WHERE id = ?',
        JSON.stringify(progress),
        id,
      );
      return progress;
    });
  }

  /** Persist the first validated interaction decision so relay retries never
   * reclassify a guaranteed turn or repeat classifier usage. */
  recordInteractionIntent(
    id: string,
    intent: SlackInteractionIntent,
  ): TurnProgress | undefined {
    return this.db.transaction(() => {
      const current = this.getProgress(id);
      if (!current || current.interactionIntent) return current;
      const progress: TurnProgress = { ...current, interactionIntent: intent };
      this.db.run(
        'UPDATE turn_jobs SET progress_json = ? WHERE id = ?',
        JSON.stringify(progress),
        id,
      );
      return progress;
    });
  }

  /** Merge adapter progress so a relay retry reuses the same Slack artifacts
   * and post-delivery cleanup remains recoverable after the job tombstone. */
  recordSlackInteractionProgress(
    id: string,
    patch: SlackInteractionProgressPatch,
  ): TurnProgress | undefined {
    return this.db.transaction(() => {
      const current = this.getProgress(id);
      if (!current) return undefined;
      const slackInteraction = {
        ...current.slackInteraction,
        ...(patch.acknowledgment
          ? {
              acknowledgment: {
                ...current.slackInteraction?.acknowledgment,
                ...patch.acknowledgment,
              },
            }
          : {}),
        ...(patch.checklist
          ? {
              checklist: {
                ...current.slackInteraction?.checklist,
                ...patch.checklist,
              },
            }
          : {}),
      };
      const progress: TurnProgress = { ...current, slackInteraction };
      this.db.run(
        'UPDATE turn_jobs SET progress_json = ? WHERE id = ?',
        JSON.stringify(progress),
        id,
      );
      return progress;
    });
  }

  /** Delivered rows can still own lightweight Slack cleanup. They are never
   * eligible for answer redelivery, only idempotent checklist/reaction repair.
   * A thread runner repairs its own rows; this sweep never takes them over. */
  listPendingSlackInteractionCleanups(limit = 100): PendingTurnJob[] {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw new Error('Slack interaction cleanup limit must be between 1 and 100.');
    }
    const rows = this.db.all(
      `SELECT ${TURN_JOB_SELECT_COLUMNS}
       FROM turn_jobs
       WHERE delivered = 1 AND progress_json LIKE '%\"cleanup\":\"pending\"%'
         AND executor = 'alarm'
       ORDER BY enqueued_at LIMIT ?`,
      limit,
    ) as unknown as TurnJobRow[];
    // A row a newer release wrote is still cleaned up instead of failing
    // every sweep and holding the alarm armed for it.
    return rows.map((row) => this.decodeWithoutRunRecords(row));
  }

  hasPendingSlackInteractionCleanup(): boolean {
    return this.db.get(
      `SELECT 1 AS pending FROM turn_jobs
       WHERE delivered = 1 AND progress_json LIKE '%\"cleanup\":\"pending\"%'
         AND executor = 'alarm'
       LIMIT 1`,
    ) !== undefined;
  }

  /**
   * Tombstone a delivered job so no later scan re-delivers it, ending with it
   * the follow-ups its run read (settleFoldMembers). Returns those follow-ups
   * (settledFoldMembers), so the caller removes their receipts with the reply.
   */
  markDelivered(id: string): TurnEndedRow[] {
    this.recordTerminalStatus(id, 'success');
    this.settleFoldMembers(id);
    this.db.run("UPDATE turn_jobs SET delivered = 1, status = 'done' WHERE id = ?", id);
    this.releaseStop(id);
    return this.settledFoldMembers(id);
  }

  /** Tombstone a job that exhausted its attempts (terminal failure). */
  markError(id: string): void {
    // A web turn ended here owes Slack no cleanup: its conversation is Chickpea's own.
    this.db.run(
      `UPDATE turn_jobs SET progress_json = REPLACE(progress_json, '"cleanup":"pending"', '"cleanup":"done"')
       WHERE id = ? AND ${webConversationIdSql("json_extract(turn_json, '$.channelId')")}`,
      id,
    );
    this.recordTerminalStatus(id, 'error');
    this.db.run("UPDATE turn_jobs SET delivered = 1, status = 'error' WHERE id = ?", id);
    this.releaseStop(id);
  }

  /** Only a never-dispatched row may be physically discarded for redrive. */
  discard(id: string): boolean {
    const deleted = this.db.run(
      'DELETE FROM turn_jobs WHERE id = ? AND dispatch_started_at IS NULL',
      id,
    );
    if (deleted.changes === 1) return true;
    this.markRecoveryRequired(id, 'post_dispatch_redrive_required');
    return false;
  }

  private purgeExpired(transaction: 'owned' | 'borrowed' = 'owned'): void {
    const now = this.now();
    const backedOff = this.db.run(
      `UPDATE turn_jobs
       SET status = 'recovery_required', recovery_reason = 'nonterminal_retention_backstop'
       WHERE delivered = 0 AND enqueued_at < ? AND status != 'recovery_required'`,
      now - TURN_JOB_RECOVERY_BACKSTOP_MS,
    );
    if (backedOff.changes > 0) {
      console.error(
        `[chickpea] ${backedOff.changes} stale TurnJob(s) require operator reconciliation`,
      );
    }
    this.db.run(
      'DELETE FROM slack_agent_bindings WHERE updated_at < ?',
      now - SLACK_AGENT_BINDING_TTL_MS,
    );
    this.db.run('DELETE FROM slack_turn_inputs WHERE staged_at < ?', now - TURN_JOB_TTL_MS);
    // Keep each actor/Agent's latest dispatched context per live binding. Other completed
    // turns retain the ordinary redelivery TTL; expired bindings retain none.
    // Build the retained-ID list once, independently of the terminal-row scan.
    // An operator-cancelled turn (cancelPendingWork) is never delivered: it is
    // terminal once settled, when nothing was dispatched or its submission
    // settled. One dispatched and unsettled is kept, for a repeat cancellation
    // to abort again. No cleanup sweep reads an undelivered row, so a cleanup
    // it still owes holds it no longer than any other.
    // A long guest run may settle before its hand-back is queued.
    const paid = hasTurnPayers();
    const cutoff = now - TURN_JOB_TTL_MS;
    const ages = paid ? [cutoff, cutoff] : [cutoff];
    const expiredTerminalPredicate = `WHERE enqueued_at < ?
         AND (
           (delivered = 1 AND progress_json NOT LIKE '%"cleanup":"pending"%')
           OR (delivered = 0 AND status = 'recovery_required' AND recovery_reason = '${OPERATOR_CANCELLED}'
             AND (flue_settlement_json IS NOT NULL OR dispatch_receipt_json IS NULL))
         )
         ${paid ? `AND (turn_json NOT LIKE '%"threadOwnerAgentId"%' OR
           (COALESCE(json_extract(flue_settlement_json, '$.settledAt'), 0) < ? AND NOT EXISTS (
           SELECT 1 FROM turn_jobs answer
           WHERE answer.thread_key = turn_jobs.thread_key AND answer.delivered = 0
             AND answer.status = 'pending'
             AND json_extract(answer.turn_json, '$.agentAsk.handedBack') = 1
             AND json_extract(answer.turn_json, '$.agentAsk.originMessageTs') =
                 json_extract(turn_jobs.turn_json, '$.agentAsk.originMessageTs')
         )))` : ''}
         AND id NOT IN (
           SELECT retained_id FROM (
             SELECT prior.id AS retained_id, ROW_NUMBER() OVER (
               PARTITION BY json_extract(prior.runtime_plan_json, '$.conversation.continuityKey'),
                 json_extract(prior.runtime_plan_json, '$.actorMembershipId'),
                 json_extract(prior.runtime_plan_json, '$.agentId')
               ORDER BY CAST(json_extract(prior.turn_json, '$.messageTs') AS REAL) DESC
             ) AS position
             FROM slack_agent_bindings b JOIN turn_jobs prior
               ON json_extract(prior.runtime_plan_json, '$.conversation.continuityKey') = b.continuity_key
             WHERE prior.runtime_plan_json IS NOT NULL AND prior.dispatch_receipt_json IS NOT NULL
           ) WHERE position = 1
         )`;
    // Isolated TurnJob stores may not have installed SettingsStore yet.
    const purgeTerminalRows = () => {
      if (this.db.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'app_settings'")) {
        const receiptKeys = RUN_RECEIPT_KEY_PREFIXES
          .map(() => `SELECT ? || id FROM turn_jobs ${expiredTerminalPredicate}`)
          .join(' UNION ALL ');
        this.db.run(
          `DELETE FROM app_settings WHERE key IN (${receiptKeys})`,
          ...RUN_RECEIPT_KEY_PREFIXES.flatMap((prefix) => [prefix, ...ages]),
        );
      }
      this.db.run(`DELETE FROM turn_jobs ${expiredTerminalPredicate}`, ...ages);
    };
    if (transaction === 'borrowed') purgeTerminalRows();
    else this.db.transaction(purgeTerminalRows);
  }

  private recordTerminalStatus(id: string, terminal: 'success' | 'error'): void {
    const current = this.getProgress(id);
    const checklist = current?.slackInteraction?.checklist;
    if (!current || !checklist) return;
    this.recordSlackInteractionProgress(id, {
      checklist: { ...checklist, terminal },
    });
  }

  /**
   * Decode a row a sweep read, or collect its id in `unreadable` when this
   * release cannot read it (see quarantineUnreadable). One such row must not
   * fail the sweep: that would stall every conversation on every pass.
   */
  private decodeReadable(row: TurnJobRow, unreadable: string[]): PendingTurnJob | undefined {
    let records: TurnJobRecords;
    try {
      records = parseTurnJobRecords(row);
    } catch {
      unreadable.push(row.id);
      return undefined;
    }
    // A replay may deliver a cached answer without a start claim. Park
    // mixed groups just like any other unsafe stored input.
    if (!this.safeStoredGroup(row, records)) {
      unreadable.push(row.id);
      return undefined;
    }
    return this.decodeRow(row, records);
  }

  private safeStoredGroup(row: TurnJobRow, records: TurnJobRecords): boolean {
    const { turn, assignment, runtimePlan } = records;
    const payer = storedPayer(this.db, assignment);
    if (!permitsPlan(payer, runtimePlan, turn)) return false;
    if (!payer) return true;
    // A foreign head runs only the executor's silent terminalization.
    if (!permitsContributor(payer, assignment.agentId, turn)) return true;
    // A first claim may still split an unfrozen group. A cached response,
    // ask or dispatched turn can bypass that claim and must be safe already.
    if (!turn.agentAsk && !turn.frontDesk && !runtimePlan && row.dispatch_started_at == null &&
        !parseTurnProgress(row.progress_json).pullRequest && row.execution_authority === 'legacy' &&
        rowExecutor(row) === 'runner') return true;
    return this.permitsPaidJob({ id: row.id, turn, assignment }, payer);
  }

  /** Decode a one-page sweep, parking the rows this release cannot read. */
  private decodeSweep(rows: readonly TurnJobRow[]): PendingTurnJob[] {
    const unreadable: string[] = [];
    const jobs = rows.flatMap((row) => this.decodeReadable(row, unreadable) ?? []);
    this.quarantineUnreadable(unreadable);
    return jobs;
  }

  /**
   * Park undelivered rows this release cannot read, such as a newer
   * release's rows after a rollback, for operator recovery. They leave every
   * sweep, a stop notice they owe is dropped (it names a runner only the row
   * can tell), and a stop they head releases the rows it holds. Plain
   * statements only: callers may hold a transaction.
   */
  private quarantineUnreadable(ids: readonly string[]): void {
    for (const id of ids) {
      this.db.run('UPDATE turn_jobs SET stop_notice_at = NULL WHERE id = ? AND delivered = 0', id);
      // A row already held for recovery keeps its original reason.
      if (this.db.get("SELECT 1 AS held FROM turn_jobs WHERE id = ? AND status = 'recovery_required'", id)) {
        continue;
      }
      this.markRecoveryRequired(id, 'stored_turn_unreadable');
    }
  }

  /**
   * Decode only the turn, its assignment and its progress, for work that
   * needs nothing more (Slack cleanup, an OAuth continuation). The run
   * records stay unread, so a row a newer release wrote (read after a
   * rollback) still decodes.
   */
  private decodeWithoutRunRecords(row: TurnJobRow): PendingTurnJob {
    return this.decodeRow(row, {
      turn: storedTurn(row.turn_json),
      assignment: JSON.parse(row.assignment_json) as ResolvedAssignment,
    });
  }

  private decodeRow(row: TurnJobRow, records = parseTurnJobRecords(row)): PendingTurnJob {
    const { turn, assignment, runtimePlan, dispatchEnvelope, dispatchReceipt, flueSettlement } = records;
    const stop = row.stop_json ? this.effectiveStop(parseTurnStopRecord(row.stop_json)) : undefined;
    const fold = this.effectiveFold(parseTurnFoldRecord(row.fold_json));
    const previousStop = this.previousThreadStop(row, turn, assignment);
    return {
      id: row.id,
      evtKey: row.evt_key,
      msgKey: row.msg_key,
      turn,
      assignment,
      ...(row.run_id ? { runId: row.run_id } : {}),
      executionAuthority: row.execution_authority,
      attempts: Number(row.attempts),
      ...(row.early_engine_json ? { earlyEngine: JSON.parse(row.early_engine_json) } : {}),
      progress: parseTurnProgress(row.progress_json),
      ...(runtimePlan ? { runtimePlan } : {}),
      ...(row.agent_instance_id ? { agentInstanceId: row.agent_instance_id } : {}),
      ...(dispatchEnvelope ? { dispatchEnvelope } : {}),
      ...(dispatchReceipt ? { dispatchReceipt } : {}),
      ...(flueSettlement ? { flueSettlement } : {}),
      ...(row.dispatch_started_at === null || row.dispatch_started_at === undefined
        ? {}
        : { dispatchStartedAt: Number(row.dispatch_started_at) }),
      ...(row.recovery_reason ? { recoveryReason: row.recovery_reason } : {}),
      ...(row.enqueued_at === null || row.enqueued_at === undefined
        ? {}
        : { enqueuedAt: Number(row.enqueued_at) }),
      ...(row.received_at === null || row.received_at === undefined
        ? {}
        : { receivedAt: Number(row.received_at) }),
      ...(rowExecutor(row) === 'runner' ? { executor: 'runner' as const } : {}),
      ...(row.executor === 'handoff' ? { handoff: true as const } : {}),
      ...(stop ? { stop } : {}),
      ...(fold ? { fold } : {}),
      ...(previousStop ? { previousStop } : {}),
    };
  }

  /**
   * The thread's previous run, when a stop stopped it (KTD3): the latest
   * delivered row enqueued before this one, dropped rows aside (they never
   * ran), is a stopped head whose ending dropped rather than released. Only
   * a row whose dispatch has not started asks: its prompt is not yet built.
   */
  private previousThreadStop(
    row: TurnJobRow,
    turn: NormalizedSlackTurn,
    assignment: ResolvedAssignment,
  ): TurnPreviousStop | undefined {
    if ((row.dispatch_started_at !== null && row.dispatch_started_at !== undefined) ||
        row.enqueued_at === null || row.enqueued_at === undefined) return undefined;
    const threadKey = stopThreadKeyOf(turn, assignment);
    if (!threadKey) return undefined;
    const previous = this.db.get(
      `SELECT stop_json FROM turn_jobs
       WHERE thread_key = ? AND delivered = 1 AND id != ? AND enqueued_at <= ?
         AND (stop_json IS NULL OR json_extract(stop_json, '$.role') IS NOT 'dropped')
       ORDER BY enqueued_at DESC, rowid DESC LIMIT 1`,
      threadKey,
      row.id,
      Number(row.enqueued_at),
    );
    const record = previous?.stop_json ? parseTurnStopRecord(previous.stop_json) : undefined;
    return record?.role === 'stopped' && record.ending?.outcome === 'dropped'
      ? { stopperUserId: record.stopperUserId, stoppedAt: record.stoppedAt }
      : undefined;
  }
}

/**
 * Deliver the stop notices due now (see TurnJobStoreLogic.listDueStopNotices),
 * side by side: a receiver answer of true acknowledges one; false or a
 * rejection leaves it owed with a backoff, the way an unconfirmed runner
 * hand-off is admitted again. Never throws for a single notice.
 */
export async function deliverDueStopNotices(input: {
  turnJobs: Pick<TurnJobStoreLogic, 'listDueStopNotices' | 'acknowledgeStopNotice' | 'deferStopNotice'>;
  receiver(notice: TurnStopNotice): Promise<boolean>;
  now?: () => number;
  limit?: number;
}): Promise<{ acknowledged: number; deferred: number }> {
  const now = input.now ?? Date.now;
  const notices = input.turnJobs.listDueStopNotices(now(), input.limit ?? STOP_NOTICE_BATCH);
  const outcomes = await Promise.all(notices.map(async (notice) => {
    let acknowledged = false;
    try {
      acknowledged = await input.receiver(notice);
    } catch {
      // The runner is unreachable or refused; the outbox retries.
    }
    if (acknowledged) input.turnJobs.acknowledgeStopNotice(notice.turnJobId);
    else input.turnJobs.deferStopNotice(notice.turnJobId, now());
    return acknowledged;
  }));
  const acknowledged = outcomes.filter(Boolean).length;
  if (acknowledged < outcomes.length) {
    console.warn('[chickpea] stop notice delivery will retry', {
      deferred: outcomes.length - acknowledged,
    });
  }
  return { acknowledged, deferred: outcomes.length - acknowledged };
}

const SLACK_REACTION_NAME = /^[a-z0-9_+-]{1,80}$/;

/**
 * A job's mid-run receipt, as its row records it (KTD9), or undefined unless
 * it names the job's own message: the only 👀 a turn may ever remove.
 */
function midRunReceiptOf(job: TurnJob): NonNullable<TurnProgress['slackInteraction']>['acknowledgment'] {
  const receipt = job.midRunReceipt;
  if (!receipt || typeof receipt !== 'object' || !job.turn || typeof job.turn !== 'object') return undefined;
  if (receipt.channelId !== job.turn.channelId || receipt.messageTs !== job.turn.messageTs ||
      typeof receipt.channelId !== 'string' || receipt.channelId.length === 0 ||
      !validSlackTs(receipt.messageTs) ||
      typeof receipt.name !== 'string' || !SLACK_REACTION_NAME.test(receipt.name)) {
    return undefined;
  }
  return {
    channelId: receipt.channelId,
    messageTs: receipt.messageTs,
    name: receipt.name,
    created: true,
    cleanup: 'pending',
    reaction: 'seen_mid_run',
  };
}

/** A mid-run 👀 Chickpea added, still up and not yet swapped for 👍. */
function unreadMidRunReceipt(
  acknowledgment: NonNullable<TurnProgress['slackInteraction']>['acknowledgment'],
): acknowledgment is NonNullable<NonNullable<TurnProgress['slackInteraction']>['acknowledgment']> {
  return acknowledgment?.reaction === 'seen_mid_run' && acknowledgment.created &&
    acknowledgment.cleanup === 'pending' && acknowledgment.read !== 'done';
}

/** The stop thread key of a turn, or undefined when its coordinates are unusable. */
function stopThreadKeyOf(turn: NormalizedSlackTurn, assignment: ResolvedAssignment): string | undefined {
  if (!turn || typeof turn !== 'object' || !assignment || typeof assignment !== 'object') return undefined;
  const threadTs = conversationThreadTs(turn, assignment.runtimeContract);
  for (const part of [turn.workspaceId, turn.channelId, threadTs]) {
    if (typeof part !== 'string' || part.length === 0 || part.includes(':')) return undefined;
  }
  return turnStopThreadKey(turn, assignment);
}

/**
 * Key one row an older release wrote without `thread_key` from its stored
 * JSON. Returns the key it wrote, or undefined for an unreadable row.
 */
function keyStopThreadRow(
  db: StateDb,
  row: Record<string, unknown>,
): { threadKey: string; messageTs?: string } | undefined {
  try {
    const turn = storedTurn(row.turn_json);
    const assignment = JSON.parse(String(row.assignment_json)) as ResolvedAssignment;
    const threadKey = stopThreadKeyOf(turn, assignment);
    if (!threadKey) return undefined;
    const messageTs = validSlackTs(turn.messageTs) ? turn.messageTs : undefined;
    db.run(
      'UPDATE turn_jobs SET thread_key = ?, message_ts = ? WHERE id = ? AND thread_key IS NULL',
      threadKey,
      messageTs ?? null,
      String(row.id),
    );
    return { threadKey, ...(messageTs ? { messageTs } : {}) };
  } catch {
    // An unreadable row stays unkeyed; it can never run either.
    return undefined;
  }
}

/** The thread runner a row's turn runs on (owner incarnation included). */
export function runnerKeyOf(job: Pick<PendingTurnJob, 'turn' | 'assignment'>): string {
  try {
    return slackAgentThreadKey(job.turn, job.assignment);
  } catch {
    return turnStopThreadKey(job.turn, job.assignment);
  }
}

/** The runner key a stored turn row runs on, or undefined for a row this release cannot read: it holds no runner. */
export function storedRunnerKey(turnJson: unknown, assignmentJson: unknown): string | undefined {
  try {
    return runnerKeyOf({
      turn: storedTurn(turnJson),
      assignment: JSON.parse(String(assignmentJson)) as ResolvedAssignment,
    });
  } catch {
    return undefined;
  }
}

/** Order two Slack timestamps exactly (seconds, then the fraction), never as floats. */
function compareSlackTs(left: string, right: string): number {
  const [leftSeconds = '', leftFraction = ''] = left.split('.');
  const [rightSeconds = '', rightFraction = ''] = right.split('.');
  const seconds = BigInt(leftSeconds) - BigInt(rightSeconds);
  if (seconds !== 0n) return seconds < 0n ? -1 : 1;
  const width = Math.max(leftFraction.length, rightFraction.length);
  const fraction = BigInt(leftFraction.padEnd(width, '0')) - BigInt(rightFraction.padEnd(width, '0'));
  return fraction === 0n ? 0 : fraction < 0n ? -1 : 1;
}

/** Every coordinate of a job that can name its conversation: its turn's and its assignment's channel, and its thread key. */
function jobCoordinates(job: TurnJob): unknown[] {
  return [job?.turn?.channelId, job?.assignment?.channelId, job?.turn && job.assignment && stopThreadKeyOf(job.turn, job.assignment)];
}

function validateSteeringRequest(request: TurnSteeringRequest, enqueue?: TurnJob): void {
  if (!request || (request.kind !== 'stop' && request.kind !== 'check_in' && request.kind !== 'message')) {
    throw new Error('Steering request kind is invalid.');
  }
  validateBoundedString(request.threadKey, 'steering thread key', 512);
  const parts = request.threadKey.split(':');
  if (parts.length !== 3 || parts.some((part) => part.length === 0)) {
    throw new Error('Steering thread key is invalid.');
  }
  if (request.kind === 'stop') {
    if (request.source !== 'typed' && request.source !== 'button') {
      throw new Error('Stop source is invalid.');
    }
    validateBoundedString(request.stopperUserId, 'stopper user id', 128);
    if (!validSlackTs(request.cutoffTs)) throw new Error('Stop cutoff timestamp is invalid.');
    if (request.speakerBotUserId !== undefined) {
      validateBoundedString(request.speakerBotUserId, 'stop speaker bot user id', 128);
    }
  }
  if (request.kind !== 'message' && request.agentId !== undefined) {
    validateBoundedString(request.agentId, 'steering agent id', 128);
  }
  if (enqueue && stopThreadKeyOf(enqueue.turn, enqueue.assignment) !== request.threadKey) {
    throw new Error('The enqueued turn does not belong to the steered thread.');
  }
}

type TurnJobRecords = Pick<
  PendingTurnJob,
  'turn' | 'assignment' | 'runtimePlan' | 'dispatchEnvelope' | 'dispatchReceipt' | 'flueSettlement'
>;

/** A web conversation is a DM: a turn that puts a web id under any other Slack kind is refused, never repaired. */
function dmShapedWebTurn(turn: NormalizedSlackTurn): NormalizedSlackTurn {
  if (!webConversationIsDmShaped(turn.channelId, slackConversationKind(turn))) {
    throw new Error('A web conversation turn is not a DM.');
  }
  return turn;
}

function storedTurn(turnJson: unknown): NormalizedSlackTurn {
  return dmShapedWebTurn(JSON.parse(String(turnJson)) as NormalizedSlackTurn);
}

/**
 * The row's records that this release reads strictly. Pure, so a throw means
 * only that this release cannot read the row: it is corrupt, or a newer
 * release wrote a shape this one does not know (read after a rollback).
 */
function parseTurnJobRecords(row: TurnJobRow): TurnJobRecords {
  return {
    turn: storedTurn(row.turn_json),
    assignment: JSON.parse(row.assignment_json) as ResolvedAssignment,
    ...(row.runtime_plan_json
      ? { runtimePlan: parseRuntimePlanV2(JSON.parse(row.runtime_plan_json)) }
      : {}),
    ...(row.dispatch_envelope_json
      ? { dispatchEnvelope: parseFlueDispatchEnvelope(JSON.parse(row.dispatch_envelope_json)) }
      : {}),
    ...(row.dispatch_receipt_json
      ? { dispatchReceipt: parseFlueDispatchReceipt(JSON.parse(row.dispatch_receipt_json)) }
      : {}),
    ...(row.flue_settlement_json
      ? { flueSettlement: parseFlueSettlement(JSON.parse(row.flue_settlement_json)) }
      : {}),
  };
}

/** Tolerant: a malformed record reads as none, so it can never suppress work. */
function parseTurnStopRecord(raw: unknown): TurnStopRecordV1 | undefined {
  if (typeof raw !== 'string' || raw.length === 0) return undefined;
  try {
    const value = JSON.parse(raw) as Record<string, unknown>;
    if (!value || typeof value !== 'object' || value.schemaVersion !== 1) return undefined;
    const at = (key: string) => Number.isSafeInteger(value[key]) ? Number(value[key]) : undefined;
    if (value.role === 'stopped') {
      const stoppedAt = at('stoppedAt');
      if ((value.source !== 'typed' && value.source !== 'button') ||
          typeof value.stopperUserId !== 'string' || !validSlackTs(value.cutoffTs) ||
          stoppedAt === undefined) return undefined;
      const ending = value.ending as Record<string, unknown> | undefined;
      const validEnding = ending && typeof ending === 'object' &&
        (ending.outcome === 'dropped' || ending.outcome === 'released') &&
        Number.isSafeInteger(ending.count) && Number.isSafeInteger(ending.at);
      return {
        schemaVersion: 1,
        role: 'stopped',
        source: value.source,
        stopperUserId: value.stopperUserId,
        cutoffTs: value.cutoffTs,
        stoppedAt,
        ...(validEnding
          ? {
              ending: {
                outcome: ending.outcome as 'dropped' | 'released',
                count: Number(ending.count),
                at: Number(ending.at),
              },
            }
          : {}),
      };
    }
    const memberAt = at('at');
    if ((value.role === 'held' || value.role === 'dropped' || value.role === 'released') &&
        typeof value.headId === 'string' && memberAt !== undefined) {
      return { schemaVersion: 1, role: value.role, headId: value.headId, at: memberAt };
    }
  } catch {
    // Malformed: treated as absent.
  }
  return undefined;
}

/** Tolerant like parseTurnStopRecord: a record this release cannot read leaves the row an ordinary turn. */
function parseTurnFoldRecord(raw: unknown): TurnFoldMemberRecordV1 | undefined {
  if (typeof raw !== 'string' || raw.length === 0) return undefined;
  try {
    const value = JSON.parse(raw) as Record<string, unknown>;
    if (!value || typeof value !== 'object' || value.schemaVersion !== 1 ||
        (value.role !== 'absorbed' && value.role !== 'informed' && value.role !== 'settled') ||
        typeof value.headId !== 'string' || typeof value.received !== 'boolean' ||
        !Number.isSafeInteger(value.cycle) || Number(value.cycle) < 0 ||
        !Number.isSafeInteger(value.at)) return undefined;
    return {
      schemaVersion: 1,
      role: value.role,
      headId: value.headId,
      cycle: Number(value.cycle),
      received: value.received,
      ...(value.toolBoundary === true ? { toolBoundary: true as const } : {}),
      at: Number(value.at),
    };
  } catch {
    return undefined;
  }
}

/**
 * The last late-fold cycle a phase may claim. Tool boundaries take the
 * sequence's first MAX_TURN_FOLD_CYCLES; the Agent counts its own
 * MAX_FOLD_CYCLES would-stop folds, which may follow every one of them.
 */
function lastFoldCycle(phase: 'start' | 'turn' | 'finish'): number {
  if (phase === 'start') return 0;
  return phase === 'turn' ? MAX_TURN_FOLD_CYCLES : MAX_TURN_FOLD_CYCLES + MAX_FOLD_CYCLES;
}

function validateFoldRequest(request: TurnFoldRequest): void {
  validateBoundedString(request.headId, 'TurnJob id', 256);
  if (request.phase === 'start') return;
  if (request.phase !== 'finish' && request.phase !== 'turn') throw new Error('Fold phase is invalid.');
  validateOpaqueAgentId(request.instanceId, 'instance id');
  if (!Number.isSafeInteger(request.received) || request.received < 0 ||
      request.received > lastFoldCycle('finish')) {
    throw new Error('Fold cycle count is invalid.');
  }
  if (typeof request.take !== 'boolean') throw new Error('Fold take flag is invalid.');
}

/** The rows that are messages: an edit row is a later version of one, never a message of its own. */
function messageRows<T extends { id: string }>(rows: readonly T[]): T[] {
  return rows.filter((row) => !isEditTurnJobId(row.id));
}

/** A row's coordinates and the 👀 Chickpea added to its message and still owes removing (KTD9). */
function endedRowOf(row: Record<string, unknown>): TurnEndedRow {
  const acknowledgment = parseTurnProgress(String(row.progress_json ?? '{}')).slackInteraction?.acknowledgment;
  const owed = acknowledgment?.created === true && acknowledgment.cleanup === 'pending';
  return {
    id: String(row.id),
    ...(row.run_id ? { runId: String(row.run_id) } : {}),
    ...(row.message_ts ? { messageTs: String(row.message_ts) } : {}),
    ...(owed
      ? {
          receipt: {
            channelId: acknowledgment.channelId,
            messageTs: acknowledgment.messageTs,
            name: acknowledgment.name,
            ...(acknowledgment.read ? { read: acknowledgment.read } : {}),
          },
        }
      : {}),
  };
}

function parseFlueDispatchEnvelope(value: unknown): FlueDispatchEnvelopeV1 {
  const record = exactObject(value, 'Flue dispatch envelope', [
    'schemaVersion',
    'agentName',
    'instanceId',
    'uid',
    'message',
    'initialData',
    'idempotencyKey',
    'previousBinding',
    'fileRepairRequested',
    'workspaceChangeToolsKept',
  ]);
  if ((record.schemaVersion !== 1 && record.schemaVersion !== 2) ||
      record.agentName !== 'chickpea-slack-v2') {
    throw new Error('Flue dispatch envelope version or agent is invalid.');
  }
  const instanceId = validateOpaqueAgentId(record.instanceId, 'instance id');
  const uid = record.uid === null ? null : validateFlueInstanceUid(record.uid);
  const body = parseDispatchMessageBody(record.message, record.schemaVersion);
  const idempotencyKey = validateBoundedString(record.idempotencyKey, 'idempotency key', 256);
  const initialData = record.initialData === undefined
    ? undefined
    : parseRuntimePlanV2(record.initialData);
  if (uid === null && !initialData) {
    throw new Error('Create-only Flue dispatch requires initial data.');
  }
  if (uid !== null && initialData) {
    throw new Error('Continued Flue dispatch cannot reseed initial data.');
  }
  // Either derivation: a row frozen before thread continuity still targets
  // its plan-addressed instance.
  if (initialData && !runtimePlanInstanceIdMatches(initialData, instanceId)) {
    throw new Error('Flue dispatch target does not match its RuntimePlanV2.');
  }
  // Validated above, but kept as admitted: a retried dispatch must resend the
  // same creation data, and a legacy plan reads differently than it was sent.
  const admittedData = initialData
    ? structuredClone(record.initialData) as AdmittedRuntimePlanData
    : undefined;
  const previousBinding = record.previousBinding === undefined
    ? undefined
    : parseBindingExpectation(record.previousBinding);
  if (record.schemaVersion === 1) {
    return {
      schemaVersion: 1,
      agentName: 'chickpea-slack-v2',
      instanceId,
      uid,
      message: { kind: 'user', body },
      ...(admittedData ? { initialData: admittedData } : {}),
      idempotencyKey,
      ...(previousBinding ? { previousBinding } : {}),
    };
  }
  const message = parseSlackSignalMessage(record.message, body, idempotencyKey, initialData);
  return {
    schemaVersion: 2,
    agentName: 'chickpea-slack-v2',
    instanceId,
    uid,
    ...(typeof record.fileRepairRequested === 'boolean' ? { fileRepairRequested: record.fileRepairRequested } : {}),
    ...(typeof record.workspaceChangeToolsKept === 'boolean' ? { workspaceChangeToolsKept: record.workspaceChangeToolsKept } : {}),
    message,
    ...(admittedData ? { initialData: admittedData } : {}),
    idempotencyKey,
    ...(previousBinding ? { previousBinding } : {}),
  };
}

function parseDispatchMessageBody(value: unknown, schemaVersion: 1 | 2): string {
  const keys = schemaVersion === 1
    ? ['kind', 'body']
    : ['kind', 'type', 'body', 'tagName', 'attributes'];
  const message = exactObject(value, 'Flue dispatch message', keys);
  if (schemaVersion === 1 && message.kind !== 'user') {
    throw new Error('Flue dispatch message kind is invalid.');
  }
  if (schemaVersion === 2 && message.kind !== 'signal') {
    throw new Error('Flue dispatch message kind is invalid.');
  }
  return validateBoundedString(message.body, 'dispatch message body', 1_000_000);
}

function parseSlackSignalMessage(
  value: unknown,
  body: string,
  idempotencyKey: string,
  initialData?: RuntimePlanV2,
): Extract<FlueDispatchEnvelopeV1, { schemaVersion: 2 }>['message'] {
  const message = exactObject(value, 'Flue dispatch message', [
    'kind', 'type', 'body', 'tagName', 'attributes',
  ]);
  if (message.kind !== 'signal' || message.type !== 'slack.message' ||
      message.tagName !== 'slack_message') {
    throw new Error('Flue Slack signal metadata is invalid.');
  }
  const attributes = exactObject(message.attributes, 'Flue Slack signal attributes', [
    'workspaceId', 'channelId', 'threadTs', 'slackUserId', 'eventId', 'messageTs', 'turnJobId',
    'conversationKind',
    'requesterText',
    'requesterTextSource',
    'requesterTimezone',
    'attachmentFileIds',
    'attachmentIntakeStatus', 'attachmentCount',
    'threadImages',
    'threadFileIds',
    'admittedListIds',
    'workspaceChangeTools',
  ]);
  const parsed = {
    workspaceId: validateBoundedString(attributes.workspaceId, 'Slack workspace id', 128),
    channelId: validateBoundedString(attributes.channelId, 'Slack channel id', 128),
    threadTs: validateBoundedString(attributes.threadTs, 'Slack thread timestamp', 80),
    ...(attributes.conversationKind === undefined
      ? {}
      : { conversationKind: validateConversationKind(attributes.conversationKind) }),
    slackUserId: validateBoundedString(attributes.slackUserId, 'Slack user id', 128),
    eventId: validateBoundedString(attributes.eventId, 'Slack event id', 256),
    messageTs: validateBoundedString(attributes.messageTs, 'Slack message timestamp', 80),
    turnJobId: validateBoundedString(attributes.turnJobId, 'TurnJob id', 256),
    ...(attributes.requesterTimezone === undefined ? {} : {
      requesterTimezone: validateBoundedString(attributes.requesterTimezone, 'Slack requester timezone', 64),
    }),
    ...(attributes.requesterText === undefined
      ? {}
      : { requesterText: validateBoundedString(attributes.requesterText, 'Slack requester text', 40_000) }),
    ...(attributes.requesterTextSource === undefined
      ? {}
      : { requesterTextSource: validateRequesterTextSource(attributes.requesterTextSource) }),
    ...(attributes.attachmentFileIds === undefined
      ? {}
      : {
          attachmentFileIds: validateAttachmentFileIds(attributes.attachmentFileIds),
        }),
    ...(attributes.attachmentIntakeStatus === undefined
      ? {}
      : { attachmentIntakeStatus: validateAttachmentIntakeStatus(attributes.attachmentIntakeStatus) }),
    ...(attributes.attachmentCount === undefined
      ? {}
      : { attachmentCount: validateAttachmentCount(attributes.attachmentCount) }),
    ...(attributes.threadImages === undefined
      ? {}
      : { threadImages: validateThreadImages(attributes.threadImages) }),
    ...(attributes.threadFileIds === undefined
      ? {}
      : { threadFileIds: validateThreadFileIds(attributes.threadFileIds) }),
    ...(attributes.admittedListIds === undefined
      ? {}
      : { admittedListIds: validateAdmittedListIds(attributes.admittedListIds) }),
    ...(attributes.workspaceChangeTools === undefined
      ? {}
      : { workspaceChangeTools: validateWorkspaceChangeTools(attributes.workspaceChangeTools) }),
  };
  if ((parsed.attachmentIntakeStatus === undefined) !== (parsed.attachmentCount === undefined)) {
    throw new Error('Flue Slack attachment intake metadata is incomplete.');
  }
  if (parsed.attachmentIntakeStatus === 'ok') {
    const ids = parsed.attachmentFileIds?.split(',') ?? [];
    if (ids.length === 0 || parsed.attachmentCount !== String(ids.length)) {
      throw new Error('Flue Slack attachment intake metadata does not match its files.');
    }
  } else if (parsed.attachmentIntakeStatus !== undefined && parsed.attachmentFileIds !== undefined) {
    throw new Error('Rejected Slack attachments cannot enter the Flue signal.');
  }
  if (parsed.turnJobId !== idempotencyKey) {
    throw new Error('Flue Slack signal does not match its TurnJob.');
  }
  if (initialData && (
    parsed.workspaceId !== initialData.conversation.workspaceId ||
    parsed.channelId !== initialData.conversation.channelId ||
    parsed.threadTs !== initialData.conversation.threadTs
  )) {
    throw new Error('Flue Slack signal does not match its RuntimePlanV2.');
  }
  return {
    kind: 'signal',
    type: 'slack.message',
    body,
    tagName: 'slack_message',
    attributes: parsed,
  };
}

function validateAdmittedListIds(value: unknown): string {
  const parsed = parseAdmittedSlackListIds(value);
  if (!parsed) throw new Error('Flue Slack List admission metadata is invalid.');
  return serializeAdmittedSlackListIds(parsed)!;
}

function validateWorkspaceChangeTools(value: unknown): 'mounted' {
  if (value === 'mounted') return value;
  throw new Error('Flue Slack change-tools signal is invalid.');
}

function validateConversationKind(value: unknown): 'channel' | 'im' | 'mpim' {
  if (value === 'channel' || value === 'im' || value === 'mpim') return value;
  throw new Error('Slack conversation kind is invalid.');
}

function validateRequesterTextSource(value: unknown): RequesterTextSource {
  if (isRequesterTextSource(value)) return value;
  throw new Error('Slack requester text source is invalid.');
}

function validateAttachmentFileIds(value: unknown): string {
  const ids = parseAttachmentFileIds(value);
  if (!ids) throw new Error('Slack attachment file ids are invalid.');
  return ids.join(',');
}

/**
 * Any non-empty key re-validates the wire shape: the attribute carries no
 * conversation of its own, and the Agent stamps its plan's key on arrival.
 */
const THREAD_IMAGE_VALIDATION_KEY = 'validation';

/** The attribute must re-parse into the list the host serialized. */
function validateThreadImages(value: unknown): string {
  const encoded = validateBoundedString(
    value,
    'Slack thread images',
    MAX_THREAD_IMAGES_ATTRIBUTE_CHARS,
  );
  if (parseThreadImageRecords(encoded, THREAD_IMAGE_VALIDATION_KEY).length === 0) {
    throw new Error('Slack thread images are invalid.');
  }
  return encoded;
}

function validateThreadFileIds(value: unknown): string {
  const fileIds = parseThreadFileIds(value);
  if (!fileIds) throw new Error('Slack thread file ids are invalid.');
  return fileIds.join(',');
}

function validateAttachmentIntakeStatus(
  value: unknown,
): 'ok' | 'too_many' | 'invalid_metadata' {
  if (value !== 'ok' && value !== 'too_many' && value !== 'invalid_metadata') {
    throw new Error('Slack attachment intake status is invalid.');
  }
  return value;
}

function validateAttachmentCount(value: unknown): string {
  const encoded = validateBoundedString(value, 'Slack attachment count', 8);
  if (!/^[1-9][0-9]{0,6}$/.test(encoded)) {
    throw new Error('Slack attachment count is invalid.');
  }
  return encoded;
}

function parseFlueDispatchReceipt(value: unknown): FlueDispatchReceiptV1 {
  const record = exactObject(value, 'Flue dispatch receipt', [
    'submissionId',
    'acceptedAt',
    'uid',
    'deduplicated',
  ]);
  if (record.deduplicated !== undefined && record.deduplicated !== true) {
    throw new Error('Flue dispatch receipt deduplicated flag is invalid.');
  }
  const acceptedAt = validateBoundedString(record.acceptedAt, 'accepted at', 80);
  if (!Number.isFinite(Date.parse(acceptedAt))) {
    throw new Error('Flue dispatch receipt accepted time is invalid.');
  }
  return {
    submissionId: validateBoundedString(record.submissionId, 'submission id', 200),
    acceptedAt,
    uid: validateFlueInstanceUid(record.uid),
    ...(record.deduplicated === true ? { deduplicated: true } : {}),
  };
}

function parseFlueSettlement(value: unknown): FlueSettlementCheckpointV1 {
  const record = exactObject(value, 'Flue settlement', [
    'outcome',
    'settledAt',
    'result',
    'failureKind',
    'dailyLimit',
    'toolCallCount',
    'fileRepairRequested',
    'workspaceChangeToolsKept',
    // Read compatibility for the bounded diagnostic briefly written by the
    // disposable authoring investigation. New checkpoints never write it.
    'debugDiagnostic',
  ]);
  const settledAt = Number(record.settledAt);
  if (!Number.isSafeInteger(settledAt) || settledAt < 0) {
    throw new Error('Flue settlement time is invalid.');
  }
  if (record.outcome === 'failed' || record.outcome === 'aborted') {
    const failureKind = oneOf(record.failureKind, FLUE_FAILURE_KINDS, 'failure kind');
    if (record.result !== undefined) throw new Error('Failed Flue settlement cannot carry a result.');
    if (record.debugDiagnostic !== undefined) {
      validateBoundedString(record.debugDiagnostic, 'legacy failure diagnostic', 2_000);
    }
    const { toolCallCount } = record;
    if (toolCallCount !== undefined && (!Number.isSafeInteger(toolCallCount) || (toolCallCount as number) < 1)) {
      throw new Error('Flue settlement tool call count is invalid.');
    }
    if (failureKind !== 'daily-limit' && record.dailyLimit !== undefined) {
      throw new Error('Flue settlement daily limit is invalid.');
    }
    return {
      outcome: record.outcome,
      settledAt,
      ...(failureKind === 'daily-limit'
        ? { failureKind, dailyLimit: parseSettledDailyLimit(record.dailyLimit) }
        : { failureKind }),
      ...(toolCallCount === undefined ? {} : { toolCallCount: toolCallCount as number }),
    };
  }
  if (record.outcome !== 'completed' || record.failureKind !== undefined || record.dailyLimit !== undefined ||
      record.toolCallCount !== undefined || record.debugDiagnostic !== undefined) {
    throw new Error('Flue settlement outcome is invalid.');
  }
  return {
    outcome: 'completed',
    settledAt,
    ...(typeof record.fileRepairRequested === 'boolean' ? { fileRepairRequested: record.fileRepairRequested } : {}),
    ...(typeof record.workspaceChangeToolsKept === 'boolean' ? { workspaceChangeToolsKept: record.workspaceChangeToolsKept } : {}),
    result: parseSettledResult(record.result),
  };
}

const FLUE_FAILURE_KINDS = [
  'agent',
  'provider',
  'invalid-output',
  'openai-subscription-reconnect',
  'openai-subscription-quota',
  'openai-subscription-policy',
  'credits-exhausted',
  'daily-limit',
  'sandbox',
  'sandbox-session-cap',
] as const;

function parseSettledDailyLimit(value: unknown): Pick<DailyLimitAdmission, 'scope' | 'resumesAt'> {
  const { scope, resumesAt } = exactObject(value, 'Flue settlement daily limit', ['scope', 'resumesAt']);
  if (!isDailyLimitScope(scope) || !Number.isSafeInteger(resumesAt) || (resumesAt as number) < 1) {
    throw new Error('Flue settlement daily limit is invalid.');
  }
  return { scope, resumesAt: resumesAt as number };
}

function parseSettledResult(value: unknown): Extract<FlueSettlementCheckpointV1, {
  outcome: 'completed';
}>['result'] {
  const record = exactObject(value, 'Flue settled result', [
    'text',
    'tablePresentations',
    'artifacts',
    'agentCreationTerminal',
    'memoryUpdate',
    'frontDeskHandoff',
    'codingModel',
    'codingWorkerUsage',
    'requestedModel',
    'returnedModel',
    'reportedUsage',
    'usageCompleteness',
    'flueSubmissionRef',
  ]);
  const text = validateBoundedString(record.text, 'settled result text', 1_000_000);
  const tablePresentations = parseSlackTablePresentations(record.tablePresentations);
  const artifacts = parseSlackArtifactReceipts(
    record.artifacts === undefined ? undefined : [record.artifacts],
  );
  const memoryUpdate = parseSlackMemoryUpdate(record.memoryUpdate === undefined ? undefined : [record.memoryUpdate]);
  const frontDeskHandoff = record.frontDeskHandoff === undefined ? undefined : parseFrontDeskHandoff(record.frontDeskHandoff);
  const agentCreationTerminal = parseSlackAgentCreationTerminalIntents(
    record.agentCreationTerminal === undefined ? undefined : [record.agentCreationTerminal],
  )[0];
  const codingModel = record.codingModel === undefined
    ? undefined
    : validateBoundedString(record.codingModel, 'coding model', 240);
  const codingWorkerUsage = parseCodingWorkerUsage(record.codingWorkerUsage);
  const requestedModel = record.requestedModel === null
    ? null
    : validateBoundedString(record.requestedModel, 'requested model', 240);
  const returnedModel = record.returnedModel === null
    ? null
    : (() => {
        const model = exactObject(record.returnedModel, 'returned model', ['provider', 'id']);
        return {
          provider: validateBoundedString(model.provider, 'returned provider', 120),
          id: validateBoundedString(model.id, 'returned model id', 240),
        };
      })();
  const reportedUsage = record.reportedUsage === null
    ? null
    : (() => {
        const usage = exactObject(record.reportedUsage, 'reported usage', [
          'inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'cacheWrite1hTokens',
          'totalTokens',
        ]);
        return {
          inputTokens: nullableTokenCount(usage.inputTokens),
          outputTokens: nullableTokenCount(usage.outputTokens),
          ...(usage.cacheReadTokens === undefined
            ? {}
            : { cacheReadTokens: nullableTokenCount(usage.cacheReadTokens) }),
          ...(usage.cacheWriteTokens === undefined
            ? {}
            : { cacheWriteTokens: nullableTokenCount(usage.cacheWriteTokens) }),
          ...(usage.cacheWrite1hTokens === undefined
            ? {}
            : { cacheWrite1hTokens: nullableTokenCount(usage.cacheWrite1hTokens) }),
          totalTokens: nullableTokenCount(usage.totalTokens),
        };
      })();
  const usageCompleteness = oneOf(
    record.usageCompleteness,
    ['complete', 'partial', 'not_reported'] as const,
    'usage completeness',
  );
  const flueSubmissionRef = record.flueSubmissionRef === undefined || record.flueSubmissionRef === null
    ? record.flueSubmissionRef
    : validateBoundedString(record.flueSubmissionRef, 'Flue submission ref', 200);
  return {
    text,
    ...(tablePresentations.length > 0 ? { tablePresentations } : {}),
    ...(artifacts.length > 0 ? { artifacts } : {}),
    ...(agentCreationTerminal ? { agentCreationTerminal } : {}),
    ...(memoryUpdate ? { memoryUpdate } : {}),
    ...(frontDeskHandoff ? { frontDeskHandoff } : {}),
    ...(codingModel ? { codingModel } : {}),
    ...(codingWorkerUsage.length > 0 ? { codingWorkerUsage } : {}),
    requestedModel,
    returnedModel,
    reportedUsage,
    usageCompleteness,
    ...(flueSubmissionRef === undefined ? {} : { flueSubmissionRef }),
  };
}

/** `handoff` rows already belong to their runner. */
function rowExecutor(row: Pick<TurnJobRow, 'executor'>): TurnJobExecutor {
  return row.executor === 'runner' || row.executor === 'handoff' ? 'runner' : 'alarm';
}

function parseFlueObservation(value: unknown): FlueTurnObservationV1 {
  const record = exactObject(value, 'Flue observation target', [
    'generation', 'workCorrelation', 'harnessRevision', 'configurationRevision',
    'executor', 'runnerKey',
  ]);
  if (record.executor !== undefined && record.executor !== 'runner') {
    throw new Error('Observation executor is invalid.');
  }
  const runnerKey = record.runnerKey === undefined
    ? undefined
    : validateBoundedString(record.runnerKey, 'observation runner key', 512);
  if ((record.executor === undefined) !== (runnerKey === undefined)) {
    throw new Error('Observation runner route is incomplete.');
  }
  const generation = validateBoundedString(record.generation, 'observation generation', 256);
  const workCorrelation = record.workCorrelation === undefined
    ? undefined
    : (() => {
        const correlation = exactObject(record.workCorrelation, 'work correlation', [
          'runId', 'runExecutionId', 'mode',
        ]);
        const runId = validateWorkCorrelationId(correlation.runId, 'run id');
        const runExecutionId = validateWorkCorrelationId(correlation.runExecutionId, 'execution id');
        if (correlation.mode !== 'observe' && correlation.mode !== 'enforce') {
          throw new Error('Work correlation mode is invalid.');
        }
        const mode: 'observe' | 'enforce' = correlation.mode;
        return { runId, runExecutionId, mode };
      })();
  const harnessRevision = record.harnessRevision === undefined
    ? undefined
    : validateSha256(record.harnessRevision, 'harness revision');
  const configurationRevision = record.configurationRevision === undefined
    ? undefined
    : (() => {
        const revision = exactObject(record.configurationRevision, 'configuration revision', [
          'agent', 'channel',
        ]);
        const agent = validatePositiveInteger(revision.agent, 'Agent revision');
        const channel = revision.channel === undefined
          ? undefined
          : validatePositiveInteger(revision.channel, 'Channel revision');
        return { agent, ...(channel ? { channel } : {}) };
      })();
  return {
    generation,
    ...(workCorrelation ? { workCorrelation } : {}),
    ...(harnessRevision ? { harnessRevision } : {}),
    ...(configurationRevision ? { configurationRevision } : {}),
    ...(runnerKey ? { executor: 'runner' as const, runnerKey } : {}),
  };
}

function validateSha256(value: unknown, label: string): string {
  const parsed = validateBoundedString(value, label, 64);
  if (!/^[a-f0-9]{64}$/.test(parsed)) throw new Error(`${label} is invalid.`);
  return parsed;
}

function validatePositiveInteger(value: unknown, label: string): number {
  if (!Number.isSafeInteger(value) || Number(value) < 1) {
    throw new Error(`${label} is invalid.`);
  }
  return Number(value);
}

function validateFlueObservation(value: FlueTurnObservationV1): void {
  parseFlueObservation(value);
}

function parseBindingExpectation(value: unknown): SlackAgentBindingExpectation {
  const record = exactObject(value, 'binding expectation', ['instanceId', 'uid']);
  return {
    instanceId: validateOpaqueAgentId(record.instanceId, 'expected instance id'),
    uid: validateFlueInstanceUid(record.uid),
  };
}

function exactObject(
  value: unknown,
  label: string,
  allowed: readonly string[],
): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label} must be an object.`);
  }
  const record = value as Record<string, unknown>;
  const allowedKeys = new Set(allowed);
  const extra = Object.keys(record).find((key) => !allowedKeys.has(key));
  if (extra) throw new Error(`${label} has unknown field ${extra}.`);
  return record;
}

function validateBoundedString(value: unknown, label: string, max: number): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > max) {
    throw new Error(`Flue ${label} is invalid.`);
  }
  return value;
}

function validateWorkCorrelationId(value: unknown, label: string): string {
  const parsed = validateBoundedString(value, label, 128);
  if (!/^[a-z][a-z0-9_-]{7,127}$/.test(parsed)) {
    throw new Error(`Flue ${label} is invalid.`);
  }
  return parsed;
}

function nullableTokenCount(value: unknown): number | null {
  if (value === null) return null;
  if (!Number.isSafeInteger(value) || Number(value) < 0) {
    throw new Error('Flue reported usage is invalid.');
  }
  return Number(value);
}

function oneOf<const T extends readonly string[]>(
  value: unknown,
  values: T,
  label: string,
): T[number] {
  if (typeof value !== 'string' || !values.includes(value)) {
    throw new Error(`Flue ${label} is invalid.`);
  }
  return value as T[number];
}

function sameJson(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function validateAgentBinding(input: SlackAgentBinding): void {
  validateOpaqueAgentId(input.continuityKey, 'continuity key');
  validateOpaqueAgentId(input.instanceId, 'instance id');
  validateFlueInstanceUid(input.uid);
  if (!Number.isSafeInteger(input.updatedAt) || input.updatedAt < 0) {
    throw new Error('Slack agent binding update time is invalid.');
  }
}

function validateAgentBindingExpectation(input: SlackAgentBindingExpectation): void {
  validateOpaqueAgentId(input.instanceId, 'expected instance id');
  validateFlueInstanceUid(input.uid);
}

function validateOpaqueAgentId(value: unknown, label: string): string {
  if (!isRuntimePlanInstanceId(value)) {
    throw new Error(`Slack agent ${label} is invalid.`);
  }
  return value;
}

function validateFlueInstanceUid(value: unknown): string {
  if (typeof value !== 'string' || !/^inst_[0-9A-HJKMNP-TV-Z]{26}$/.test(value)) {
    throw new Error('Slack agent binding uid is invalid.');
  }
  return value;
}

export function replayTextForTurnProgress(progress: TurnProgress): string | undefined {
  const pullRequest = progress.pullRequest;
  if (!pullRequest) return undefined;
  return `Pull request #${pullRequest.number} is already open: ${renderSlackMarkdownActionLink(
    slackActionLink(pullRequest.url, 'View pull request'),
  )}`;
}

function parseTurnProgress(raw: string): TurnProgress {
  try {
    const parsed = JSON.parse(raw) as TurnProgress;
    const progress: TurnProgress = {};
    if (
      parsed?.interactionIntent &&
      typeof parsed.interactionIntent === 'object' &&
      typeof parsed.interactionIntent.disposition === 'string'
    ) {
      progress.interactionIntent = structuredClone(parsed.interactionIntent);
    }
    const slackInteraction = parsed?.slackInteraction;
    if (slackInteraction && typeof slackInteraction === 'object') {
      const acknowledgment = slackInteraction.acknowledgment;
      const checklist = slackInteraction.checklist;
      progress.slackInteraction = {
        ...(isValidAcknowledgmentProgress(acknowledgment)
          ? { acknowledgment: { ...acknowledgment } }
          : {}),
        ...(isValidChecklistProgress(checklist)
          ? { checklist: { ...checklist } }
          : {}),
      };
    }
    const pullRequest = parsed?.pullRequest;
    if (
      pullRequest &&
      Number.isSafeInteger(pullRequest.number) &&
      pullRequest.number > 0 &&
      typeof pullRequest.url === 'string' &&
      typeof pullRequest.repository === 'string' &&
      (pullRequest.branch === undefined || typeof pullRequest.branch === 'string')
    ) {
      progress.pullRequest = { ...pullRequest };
    }
    const usage = parsed?.usageTelemetry;
    if (
      usage &&
      typeof usage.executionId === 'string' &&
      ['admission', 'terminal', 'repair'].every((phase) => {
        const outcome = usage[phase as keyof Omit<typeof usage, 'executionId'>];
        return outcome === undefined ||
          outcome === 'recorded' || outcome === 'timed_out' || outcome === 'failed';
      })
    ) {
      progress.usageTelemetry = { ...usage };
    }
    return progress;
  } catch {
    // Malformed progress is treated as absent so it can never suppress work.
  }
  return {};
}


function isValidAcknowledgmentProgress(
  value: unknown,
): value is NonNullable<NonNullable<TurnProgress['slackInteraction']>['acknowledgment']> {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.channelId === 'string' &&
    typeof candidate.messageTs === 'string' &&
    typeof candidate.name === 'string' &&
    typeof candidate.created === 'boolean' &&
    (candidate.cleanup === 'pending' || candidate.cleanup === 'done') &&
    (candidate.read === undefined || candidate.read === 'owed' || candidate.read === 'done');
}

function isValidChecklistProgress(
  value: unknown,
): value is NonNullable<NonNullable<TurnProgress['slackInteraction']>['checklist']> {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.channelId === 'string' &&
    typeof candidate.threadTs === 'string' &&
    typeof candidate.messageTs === 'string' &&
    (candidate.cleanup === 'pending' || candidate.cleanup === 'done') &&
    (candidate.terminal === undefined ||
      candidate.terminal === 'success' || candidate.terminal === 'error');
}
