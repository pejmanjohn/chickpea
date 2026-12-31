import { NamedError } from '../core-error.ts';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import { checkSlackBlocks } from './ui/block-kit-limits.ts';
import { schemaInstallRequired, type StateDb } from '../state/state-db.ts';
import {
  isSemanticTargetFamily,
  type ActivityKind,
  type SemanticActivityPhase,
  type SemanticTargetFamily,
} from '../activity/semantic.ts';
import type { ProgressiveStreamingMode } from '../memory/tool-policy.ts';
import { hasCredentialLikeContent } from '../security/content-validation.ts';
import { SlackArtifactReceiptSchema } from './artifact-receipts.ts';
import type { SlackReplyClosing } from './reply-continuations.ts';
import * as v from 'valibot';

export const SLACK_PRESENTATION_RETENTION_MS = 30 * 24 * 60 * 60 * 1_000;
export const SLACK_PRESENTATION_FINALIZED_TTL_MS = 7 * 24 * 60 * 60 * 1_000;
const MAX_SLACK_PENDING_APPEND_BYTES = 128 * 1_024;

/**
 * One workspace's share of `chat.appendStream`. Slack rates the method Tier 4
 * ("100+ per minute"), counted per method per workspace per app, with bursts
 * allowed; it is not a per-channel limit. One token per 600 ms is 100 a
 * minute, and a burst of ten lets several threads that start together each
 * open their stream without waiting. A reservation the budget cannot grant
 * yet is deferred by the caller, never a reason to stop streaming.
 */
export const DEFAULT_SLACK_APPEND_BUDGET = {
  capacity: 10,
  refillWindowMs: 600,
} as const;

const DEFAULT_SLACK_ACTIVITY_STATUS_BUDGET = {
  // Admission and the first observed phase may occur in the same second.
  // Later observed phases are already serialized by the one-second turn queue.
  capacity: 2,
  refillWindowMs: 1_000,
} as const;

/** The Slack history reads that share a per-workspace budget. */
export type SlackReadMethod = 'conversations.history' | 'conversations.replies';

/**
 * One workspace's share of a Slack history read. An app that is not listed
 * on the Slack Marketplace may call `conversations.history` and
 * `conversations.replies` once a minute per workspace, each method counted
 * on its own, so every reader of a workspace books from one row per method.
 */
export const DEFAULT_SLACK_READ_BUDGET = {
  capacity: 1,
  refillWindowMs: 60_000,
} as const;

const SLACK_READ_BUDGET_TABLES = {
  'conversations.history': 'slack_workspace_history_read_budgets',
  'conversations.replies': 'slack_workspace_replies_read_budgets',
} as const satisfies Record<SlackReadMethod, string>;

type SlackNamedBudgetTable =
  | 'slack_workspace_activity_status_budgets'
  | typeof SLACK_READ_BUDGET_TABLES[SlackReadMethod];

export type SlackProgressiveEligibilityReason =
  | 'safe_early_release'
  // Effect-capable plans: answer text may stream only after a declaration the
  // model makes once its last tool has settled.
  | 'final_answer_release'
  | 'operations_disabled'
  // Retired: memory's delivery lease still fails closed after a stream, which
  // the failure notice then replaces. Kept so previously frozen rows still parse.
  | 'memory'
  // Retired: a Cloudflare sandbox always carries repository grants, so
  // `effect_capable` decides first. Kept so previously frozen rows still parse.
  | 'sandbox'
  | 'recovery'
  | 'effect_capable'
  | 'concurrent_join'
  | 'artifact'
  | 'other';

type SlackProgressiveEligibility =
  | { status: 'pending' }
  | {
      status: 'frozen';
      allowed: boolean;
      reason: SlackProgressiveEligibilityReason;
    };

type SlackPresentationStreamState =
  | 'absent'
  | 'starting'
  | 'streaming'
  | 'reconciling'
  | 'finalizing'
  | 'artifact_delivered'
  | 'finalized'
  | 'fallback'
  | 'unknown';

type SlackPresentationOutcome =
  | 'progressive'
  | 'terminal_only'
  | 'fallback'
  | 'corrected'
  | 'withdrawn'
  | 'unknown';

type SlackPresentationDegradationReason =
  | 'budget_exhausted'
  | 'workspace_cooldown'
  | 'rate_limited'
  | 'unsafe_incomplete_block'
  | 'continuity_unresolved'
  | 'runtime_gate_disabled'
  | 'policy_ineligible'
  | 'effect_capable'
  | 'legacy_no_run'
  | 'unsupported_contract'
  | 'unknown_effect'
  // The attempt's progressive relay could not be set up; it answered at the end.
  | 'relay_setup_failed';

export type SlackProgressiveIntentDenialReason =
  | 'late_declaration'
  | 'repeated_declaration'
  | 'declaration_failed'
  | 'mismatched_declaration'
  | 'non_presentation_tool'
  // A final-answer declaration shared its model step with another tool, or
  // arrived while an earlier tool call was still unsettled.
  | 'concurrent_tool'
  | 'structured_output'
  | 'reset'
  | 'identity_conflict'
  | 'persistence_failure'
  | 'runtime_denied';

/**
 * The tool call id a host release records its intent under: the host, not
 * the model's `stream_answer`, requested streaming (host-release-relay.ts).
 * Stored rows read it as any other requested intent.
 */
export const HOST_RELEASE_INTENT_ID = 'host_release';

export type SlackProgressiveIntent =
  | { status: 'unresolved' }
  | { status: 'pending'; toolCallId: string }
  | { status: 'requested'; toolCallId: string; requestedAt: number }
  | { status: 'not_requested'; decidedAt: number }
  | {
      status: 'denied';
      reason: SlackProgressiveIntentDenialReason;
      decidedAt: number;
    };

interface SlackPresentationPersona {
  name: string;
  avatarUrl: string;
  avatarRevision: number;
}

export type SlackPresentationOwner =
  | { kind: 'selected_agent'; persona: SlackPresentationPersona }
  /** The Agent posts as its own Slack app's bot: its name, and never a persona override. */
  | { kind: 'agent_app'; agentName: string }
  | { kind: 'chickpea' };

export type SlackPresentationReceiptCertainty =
  | 'pending'
  | 'acknowledged'
  | 'failed'
  | 'unknown';

interface SlackPresentationOperationReceipt {
  operationId: string;
  certainty: SlackPresentationReceiptCertainty;
}

type SlackPresentationActivityKind = ActivityKind;

export interface SlackPresentationActivity {
  kind: SlackPresentationActivityKind;
  action: string;
  object: string;
  /** Added by semantic status V1; absent only on compatible older rows. */
  family?: SemanticTargetFamily;
  /** Added by semantic status V1; absent only on compatible older rows. */
  phase?: SemanticActivityPhase;
  generation: number;
  sequence: number;
  operation: SlackPresentationOperationReceipt;
}

/** Durable coordinate for the one visible activity artifact owned by this Run. */
export type SlackPresentationActivityProjection =
  | { surface: 'unselected'; state: 'absent' }
  | {
      surface: 'message';
      state: 'selected' | 'visible' | 'cleared';
      messageTs?: string;
    }
  | {
      surface: 'assistant_status';
      state: 'selected' | 'visible' | 'unavailable' | 'cleared';
    };

export type SlackPresentationTaskOutcome =
  | 'completed'
  | 'changed'
  | 'skipped'
  | 'failed'
  | 'not_run';

type SlackPresentationLifecyclePhase =
  | 'admitted'
  | 'active'
  | 'terminal_intended'
  | 'settled'
  | 'recovery_required';

/** Slack Agent Session state vocabulary; delivery outcome is intentionally separate. */
export type SlackPresentationAgentSessionState =
  | 'processing'
  | 'active'
  | 'suspended'
  | 'closed';

interface SlackPresentationAgentSession {
  desired: SlackPresentationAgentSessionState;
  acknowledged: SlackPresentationAgentSessionState | 'none';
  operation?: SlackPresentationOperationReceipt;
  /** Terminal reason this shared effect no longer requires repair. */
  disposition?: 'superseded' | 'unavailable';
}

/** A terminal's reason recorded beside its result (see SlackPresentationTerminalDelivery). */
export type SlackPresentationTerminalReason = 'stopped';

type SlackPresentationTerminalDelivery =
  | { state: 'none' }
  | {
      state: 'intended';
      result: 'answer' | 'failure' | 'legacy';
      operation: SlackPresentationOperationReceipt;
      /**
       * Why the run ended, beside the closed result: `stopped` is a stop
       * note (KTD3), an `answer` whose session settles `active`. Absent on
       * every other terminal; an older release reads the result alone.
       */
      reason?: SlackPresentationTerminalReason;
    }
  | {
      /** Further terminal writes were stopped after the delivery budget was
       * exhausted. An uncertain prior write may still be visible in Slack. */
      state: 'abandoned';
      result: 'failure';
      operation: SlackPresentationOperationReceipt & { certainty: 'failed' };
    };

type SlackPresentationCleanup =
  | { state: 'not_required'; disposition?: 'superseded' }
  | {
      state: 'required';
      target: 'activity' | 'agent_session';
      operation: SlackPresentationOperationReceipt;
    };

/** One follow-up message of a reply longer than a single Slack message. */
interface SlackPresentationContinuationPart {
  /** Canonical markdown this message carries; rendered when it posts. */
  text: string;
  operation?: SlackPresentationOperationReceipt;
  messageTs?: string;
}

/**
 * Ordered children of the canonical final. The terminal delivery above stays
 * the one final; these parts post only after it is acknowledged. `closing`
 * is frozen with the plan, so repair renders the last part without the turn.
 */
interface SlackPresentationContinuations {
  state: 'active' | 'delivered' | 'abandoned';
  /**
   * How the answer was split when the plan froze. A final that posts fresh
   * instead of on its stream splits the same way, so it ends exactly where
   * these follow-ups begin.
   */
  split?: SlackReplySplit;
  parts: SlackPresentationContinuationPart[];
  closing: SlackReplyClosing;
  /**
   * Times Slack refused an unsent part's content outright and the parts
   * from it on were re-split smaller. Absent until the first refusal.
   */
  resplits?: number;
  /**
   * The plan's parts were sized by their rendered blocks and Slack's escaped
   * count as well as raw characters. A plan without it was frozen by an
   * earlier build, so its first message is recomputed by raw length alone.
   */
  shaped?: true;
  /**
   * The shape counted each header block's measured size overhead. A shaped
   * plan without it was frozen before that bound, so its first message is
   * recomputed without the overhead and still ends where its follow-ups begin.
   */
  headerOverhead?: true;
}

/** Options of `splitSlackMarkdownReply` that shape the first message. */
export interface SlackReplySplit {
  minFirstPartLength?: number;
  firstPartLimit?: number;
  /** Recovery only: one more follow-up after a smaller first message. */
  maxParts?: number;
}

/** Three follow-ups, or four after a recovery's smaller first message. */
export const MAX_SLACK_CONTINUATION_PARTS = 4;

/**
 * Re-splits after Slack refuses a follow-up's content: two at smaller sizes,
 * then one that carries only the shortened note and the footer.
 */
export const MAX_SLACK_CONTINUATION_RESPLITS = 3;

/** Follow-up messages a plan split this way may hold. */
export function slackContinuationPartAllowance(split: SlackReplySplit | undefined): number {
  return Math.min(
    MAX_SLACK_CONTINUATION_PARTS,
    (split?.maxParts ?? MAX_SLACK_CONTINUATION_PARTS) - 1,
  );
}
const MAX_SLACK_CONTINUATION_TEXT_CHARS = 12_000;
const MAX_SLACK_CLOSING_FACT_BYTES = 2_048;
const MAX_SLACK_CLOSING_TABLE_BYTES = 128 * 1_024;
/** Display components (cards, charts, details) on a reply's last message. */
const MAX_SLACK_CLOSING_COMPONENT_BLOCKS = 8;
const MAX_SLACK_CLOSING_COMPONENT_BYTES = 64 * 1024;
const MAX_SLACK_CLOSING_FILES = 10;

interface SlackPresentationRepairSchedule {
  attempts: number;
  nextRetryAt: number;
}

export interface SlackPresentationRoot {
  workspaceId: string;
  channelId: string;
  threadTs: string;
  requesterUserId: string;
}

interface SlackPresentationStream {
  state: SlackPresentationStreamState;
  messageTs?: string;
  /** Exact interim stream being removed before a combined file reply. */
  priorStreamMessageTs?: string;
  flue?: {
    instanceId: string;
    submissionId: string;
    messageId?: string;
    lastAcceptedPosition?: { batch: number; index: number };
  };
  acknowledgedByteLength: number;
  slackAppendCursor: number;
  acknowledgedPrefixHash?: string;
  pendingAppend?: {
    cursor: number;
    from: number;
    to: number;
    hash: string;
  };
  presentationOutcome?: SlackPresentationOutcome;
  degradationReason?: SlackPresentationDegradationReason;
  /** Answer bytes the terminal effect delivered beyond the progressive prefix. */
  terminalSuffixBytes?: number;
}

interface SlackPresentationPlan {
  displayMode: 'timeline' | 'plan';
  tasks: Array<{
    id: string;
    title: string;
    status: 'pending' | 'in_progress' | 'complete' | 'error';
  }>;
}

interface SlackPresentationTaskV3 {
  id: string;
  title: string;
  /** Slack-compatible projection status; semantic outcome remains authoritative. */
  status: 'pending' | 'in_progress' | 'complete' | 'error';
  outcome?: SlackPresentationTaskOutcome;
  detail?: string;
}

/**
 * A reply the Agent posted mid-run (KTD14). It is recorded before it posts,
 * so a restarted turn never answers the same message twice.
 */
export interface SlackPresentationMidRunReply {
  /** The message it answers, one the response read mid-run. */
  messageTs: string;
  /** When it was recorded: replies keep a minimum spacing. */
  at: number;
  /** Slack accepted it. */
  posted?: true;
}

export interface SlackPresentationPlanV3 {
  displayMode: 'timeline' | 'plan';
  tasks: SlackPresentationTaskV3[];
}

interface SlackPresentationTelemetry {
  eligibilityDecidedAt?: number;
  firstProgressiveEffectAt?: number;
}

interface SlackRunPresentationBase {
  runId: string;
  turnJobId: string;
  bindingId: string;
  workBindingGeneration: number;
  runFencingToken: number;
  projectionVersion: number;
  progressiveEligibility: SlackProgressiveEligibility;
  root: SlackPresentationRoot;
  stream: SlackPresentationStream;
  title?: { valueHash: string; outcome: 'pending' | 'set' | 'failed' };
  /** Content-free event times used only for aggregate delivery evidence. */
  telemetry?: SlackPresentationTelemetry;
  repairRequired: boolean;
  createdAt: number;
  updatedAt: number;
}

interface SlackRunPresentationV1 extends SlackRunPresentationBase {
  schemaVersion: 1;
  /** Immutable legacy Agent authorship captured before any Slack effect. */
  persona?: SlackPresentationPersona;
  plan?: SlackPresentationPlan;
  features: {
    progressiveStreaming: boolean;
    nativeTasks: boolean;
  };
}

interface SlackRunPresentationV2 extends SlackRunPresentationBase {
  schemaVersion: 2;
  /** Immutable legacy Agent authorship captured before any Slack effect. */
  persona?: SlackPresentationPersona;
  plan?: SlackPresentationPlan;
  progressiveIntent: SlackProgressiveIntent;
}

export interface SlackRunPresentationV3 extends SlackRunPresentationBase {
  schemaVersion: 3;
  /** Preserves the established progressive-intent state machine across the V3 boundary. */
  progressiveIntent: SlackProgressiveIntent;
  /** Frozen before the first visible effect. Chickpea intentionally has no synthetic persona. */
  owner: SlackPresentationOwner;
  /** V3 callers use owner; this property remains absent on durable V3 state. */
  persona?: never;
  sessionGeneration: number;
  currentActivity?: SlackPresentationActivity;
  activityProjection: SlackPresentationActivityProjection;
  lifecyclePhase: SlackPresentationLifecyclePhase;
  agentSession: SlackPresentationAgentSession;
  terminalDelivery: SlackPresentationTerminalDelivery;
  cleanup: SlackPresentationCleanup;
  /** Follow-up messages of a long answer, absent when it fits in one message. */
  continuations?: SlackPresentationContinuations;
  /** Durable pacing for background repair, absent until the first drain attempt. */
  repair?: SlackPresentationRepairSchedule;
  plan?: SlackPresentationPlanV3;
  /** The Agent's mid-run replies, in order; absent until the first. */
  midRunReplies?: SlackPresentationMidRunReply[];
  compatibility: {
    sourceSchemaVersion: 1 | 2 | 3;
    legacyPersona?: SlackPresentationPersona;
    legacyFeatures?: SlackRunPresentationV1['features'];
    legacyProgressiveIntent?: SlackProgressiveIntent;
  };
}

export type SlackRunPresentation =
  | SlackRunPresentationV1
  | SlackRunPresentationV2
  | SlackRunPresentationV3;

/**
 * Upgrade legacy product truth in memory without claiming that a legacy persona
 * was a reliable selected-Agent capability. Coordinates remain byte-for-byte
 * identical; callers may persist the result with `upgrade_to_v3` later.
 */
export function upgradeSlackRunPresentation(
  presentation: SlackRunPresentation,
): SlackRunPresentationV3 {
  if (presentation.schemaVersion === 3) return structuredClone(presentation);
  const lifecyclePhase = legacyLifecyclePhase(presentation.stream.state);
  const terminalDelivery = legacyTerminalDelivery(presentation);
  return {
    schemaVersion: 3,
    runId: presentation.runId,
    turnJobId: presentation.turnJobId,
    bindingId: presentation.bindingId,
    workBindingGeneration: presentation.workBindingGeneration,
    runFencingToken: presentation.runFencingToken,
    projectionVersion: presentation.projectionVersion,
    progressiveEligibility: structuredClone(presentation.progressiveEligibility),
    progressiveIntent: presentation.schemaVersion === 2
      ? structuredClone(presentation.progressiveIntent)
      : { status: 'not_requested', decidedAt: presentation.createdAt },
    owner: { kind: 'chickpea' },
    sessionGeneration: presentation.workBindingGeneration,
    activityProjection: { surface: 'unselected', state: 'absent' },
    root: structuredClone(presentation.root),
    stream: structuredClone(presentation.stream),
    ...(presentation.plan ? { plan: upgradeLegacyPlan(presentation.plan) } : {}),
    ...(presentation.title ? { title: structuredClone(presentation.title) } : {}),
    ...(presentation.telemetry
      ? { telemetry: structuredClone(presentation.telemetry) }
      : {}),
    lifecyclePhase,
    agentSession: {
      desired: lifecyclePhase === 'settled' ? 'active' : 'processing',
      acknowledged: 'none',
    },
    terminalDelivery,
    cleanup: { state: 'not_required' },
    compatibility: {
      sourceSchemaVersion: presentation.schemaVersion,
      ...(presentation.persona
        ? { legacyPersona: structuredClone(presentation.persona) }
        : {}),
      ...(presentation.schemaVersion === 1
        ? { legacyFeatures: structuredClone(presentation.features) }
        : { legacyProgressiveIntent: structuredClone(presentation.progressiveIntent) }),
    },
    repairRequired: presentation.repairRequired,
    createdAt: presentation.createdAt,
    updatedAt: presentation.updatedAt,
  };
}

export function presentationAllowsProgressive(
  presentation: SlackRunPresentation,
): boolean {
  return presentation.schemaVersion !== 1 || presentation.features.progressiveStreaming;
}

export function presentationUsesNativeTasks(
  presentation: SlackRunPresentation,
): boolean {
  return presentation.schemaVersion !== 1 || presentation.features.nativeTasks;
}

interface SlackRunPresentationCreateInputBase {
  runId: string;
  turnJobId: string;
  bindingId: string;
  workBindingGeneration: number;
  runFencingToken: number;
  root: SlackPresentationRoot;
  taskLabels?: readonly string[];
}

type SlackRunPresentationCreateInput =
  | (SlackRunPresentationCreateInputBase & {
      /** Test and migration seam only. New admissions continue to default to V2. */
      schemaVersion?: 1 | 2;
      features?: Partial<SlackRunPresentationV1['features']>;
      persona?: SlackPresentationPersona;
    })
  | (SlackRunPresentationCreateInputBase & {
      schemaVersion: 3;
      owner: SlackPresentationOwner;
      sessionGeneration: number;
      /** Absent freezes this run to native Agent Session lifecycle only. */
      currentActivity?: SlackPresentationActivity;
      features?: never;
      persona?: never;
    });

export type SlackPresentationMutation =
  | { kind: 'upgrade_to_v3' }
  | {
      kind: 'freeze_progressive_eligibility';
      eligibility: {
        allowed: boolean;
        reason: SlackProgressiveEligibilityReason;
      };
    }
  | { kind: 'advance_run_fence'; runFencingToken: number }
  | { kind: 'progressive_intent_candidate'; toolCallId: string }
  | { kind: 'progressive_intent_requested'; toolCallId: string }
  | { kind: 'progressive_intent_not_requested' }
  | {
      kind: 'progressive_intent_denied';
      reason: SlackProgressiveIntentDenialReason;
    }
  | { kind: 'stream_start_intent' }
  | {
      kind: 'stream_started';
      messageTs: string;
      flue: {
        instanceId: string;
        submissionId: string;
        messageId?: string;
      };
    }
  | {
      kind: 'append_intent';
      position: { batch: number; index: number };
      from: number;
      to: number;
      hash: string;
    }
  | { kind: 'append_acknowledged'; cursor: number; acknowledgedPrefixHash: string }
  | { kind: 'append_rejected'; cursor: number }
  | {
      kind: 'close_stream';
      outcome?: Extract<
        SlackPresentationOutcome,
        'progressive' | 'terminal_only' | 'corrected' | 'withdrawn'
      >;
      degradationReason?: SlackPresentationDegradationReason;
      terminalSuffixBytes?: number;
    }
  | { kind: 'mark_finalizing' }
  | { kind: 'mark_fallback'; outcome: 'fallback' }
  /** The terminal is a staged file share, which Slack cannot stream. */
  | { kind: 'mark_file_share_intent' }
  | { kind: 'retire_stream_for_file_share' }
  | { kind: 'file_share_stream_retired'; messageTs: string }
  | {
      kind: 'mark_artifact_delivered';
      outcome: SlackPresentationOutcome;
      messageTs?: string;
    }
  | { kind: 'mark_finalized' }
  | { kind: 'mark_non_stream_finalized' }
  | { kind: 'mark_unknown'; degradationReason: SlackPresentationDegradationReason }
  | { kind: 'reconcile_unknown_stream' }
  /** Slack definitively reports the finalizing stream's message missing. */
  | { kind: 'stream_message_lost'; messageTs: string }
  /** A non-terminal stream start never recorded its Slack coordinate. */
  | { kind: 'stream_coordinate_lost' }
  /** An open stream is closed before Slack can seal it; the final posts fresh. */
  | { kind: 'retire_aged_stream'; messageTs: string }
  | { kind: 'adopt_plan'; taskLabels: readonly string[] }
  | { kind: 'set_task_status'; status: 'in_progress' | 'complete' | 'error' }
  | {
      kind: 'transition_task';
      taskId: string;
      to: 'in_progress' | SlackPresentationTaskOutcome;
      detail?: string;
    }
  | { kind: 'set_lifecycle_phase'; phase: SlackPresentationLifecyclePhase }
  | { kind: 'record_repair_attempt'; nextRetryAt: number }
  | { kind: 'set_current_activity'; activity: SlackPresentationActivity }
  | { kind: 'retry_activity'; operationId: string }
  | {
      kind: 'select_activity_projection';
      surface: Exclude<SlackPresentationActivityProjection['surface'], 'unselected'>;
    }
  | {
      kind: 'record_activity_receipt';
      operationId: string;
      certainty: Exclude<SlackPresentationReceiptCertainty, 'pending'>;
      messageTs?: string;
    }
  | { kind: 'mark_activity_unavailable' }
  | {
      kind: 'set_agent_session_desired';
      desired: SlackPresentationAgentSessionState;
      operationId: string;
    }
  | {
      kind: 'record_agent_session_receipt';
      operationId: string;
      certainty: Exclude<SlackPresentationReceiptCertainty, 'pending'>;
      acknowledged?: SlackPresentationAgentSessionState;
    }
  | { kind: 'retry_agent_session'; operationId: string }
  | { kind: 'mark_agent_session_unavailable' }
  | { kind: 'supersede_shared_repair_effects' }
  | {
      kind: 'record_terminal_delivery_intent';
      operationId: string;
      result: 'answer' | 'failure';
      /** Only with an `answer`: the terminal is a stop note. */
      reason?: SlackPresentationTerminalReason;
    }
  | {
      kind: 'record_terminal_delivery_receipt';
      operationId: string;
      certainty: Exclude<SlackPresentationReceiptCertainty, 'pending'>;
    }
  | { kind: 'abandon_terminal_delivery'; operationId: string }
  | {
      kind: 'record_continuation_plan';
      split?: SlackReplySplit;
      /** Recovery re-plans a set none of whose parts has started; no parts drops it. */
      replace?: true;
      /** Parts sized by rendered shape; set by every current build. */
      shaped?: true;
      /** The shape counted header block overhead; set by every current build. */
      headerOverhead?: true;
      parts: readonly string[];
      closing: SlackReplyClosing;
    }
  | { kind: 'record_continuation_intent'; index: number; operationId: string }
  | {
      kind: 'record_continuation_receipt';
      index: number;
      operationId: string;
      certainty: Exclude<SlackPresentationReceiptCertainty, 'pending'>;
      messageTs?: string;
    }
  | {
      /**
       * Slack refused the next part's content outright, so nothing posted:
       * replace it and every later part with a smaller split of their text.
       */
      kind: 'resplit_continuations';
      index: number;
      parts: readonly string[];
    }
  | { kind: 'abandon_continuations' }
  | { kind: 'supersede_failed_answer_delivery'; operationId: string }
  | { kind: 'supersede_failed_failure_delivery'; operationId: string }
  | { kind: 'retry_terminal_delivery'; operationId: string }
  | {
      kind: 'record_cleanup_intent';
      operationId: string;
      target: 'activity' | 'agent_session';
    }
  | {
      kind: 'record_cleanup_receipt';
      operationId: string;
      certainty: Exclude<SlackPresentationReceiptCertainty, 'pending'>;
    }
  | { kind: 'retry_cleanup'; operationId: string }
  | { kind: 'record_title_intent'; valueHash: string }
  | { kind: 'record_title_outcome'; outcome: 'set' | 'failed' }
  /** A mid-run reply about to post, stamped now; refused once the final is under way. */
  | { kind: 'reserve_midrun_reply'; messageTs: string }
  | { kind: 'record_midrun_reply_posted'; messageTs: string };

export interface SlackPresentationTransitionInput {
  runId: string;
  workBindingGeneration: number;
  runFencingToken: number;
  expectedProjectionVersion: number;
  expectedStreamState: SlackPresentationStreamState;
  mutation: SlackPresentationMutation;
}

export type SlackPresentationTransitionResult =
  | { outcome: 'applied'; presentation: SlackRunPresentation }
  | { outcome: 'missing' | 'stale' };

export type SlackAppendReservation =
  | { outcome: 'reserved'; budgetVersion: number }
  | { outcome: 'cooldown'; retryAt: number; budgetVersion: number }
  | { outcome: 'exhausted'; retryAt: number; budgetVersion: number };

/**
 * A workspace append slot. `scheduled` books a slot in the near future, in
 * arrival order: the caller waits until `at` and appends without asking
 * again, so concurrent streams take turns instead of racing for each refill.
 */
export type SlackAppendBooking =
  | SlackAppendReservation
  | { outcome: 'scheduled'; at: number; budgetVersion: number };

/** How far ahead a workspace append slot may be booked. */
export const SLACK_APPEND_BOOKING_HORIZON_MS = 20_000;

interface SlackAppendBudgetPolicy {
  capacity: number;
  refillWindowMs: number;
}

interface SlackPresentationRetentionTombstone {
  streamState: SlackPresentationStreamState;
  repairRequired: boolean;
  expiredAt: number;
  tombstonedAt: number;
}

export interface SlackPresentationSummary {
  workspaceId: string;
  total: number;
  truncated: boolean;
  streamStates: Record<string, number>;
  eligibility: Record<string, number>;
  outcomes: Record<string, number>;
  degradations: Record<string, number>;
  offers: Record<string, number>;
  intents: Record<string, number>;
  policyOutcomes: Record<string, number>;
  acceptedBytes: { total: number; max: number };
  latencyMs: {
    offerToRequest: SlackPresentationLatencySummary;
    requestToFirstEffect: SlackPresentationLatencySummary;
    total: SlackPresentationLatencySummary;
  };
}

interface SlackPresentationLatencySummary {
  count: number;
  min: number | null;
  p50: number | null;
  p90: number | null;
  max: number | null;
}

export interface SlackPresentationFinalizationRecord {
  schemaVersion: 1;
  runRef: string;
  presentationSchemaVersion: 1 | 2 | 3;
  offer: string;
  intent: string;
  policyOutcome: string;
  deliveryOutcome: SlackPresentationOutcome | 'pending';
  degradation: SlackPresentationDegradationReason | 'none';
  acceptedBytes: number;
  /** Answer bytes delivered by the terminal Slack effect instead of appends. */
  terminalSuffixBytes: number;
  /**
   * Appends this writer deferred for the workspace append budget, the time
   * they waited, the appends it left to a later append or the terminal, and
   * the appends Slack answered `ratelimited`. Present only when one of them
   * is not zero. Counts, never content.
   */
  appendBudget?: { deferrals: number; deferredMs: number; yielded: number; rateLimited: number };
  timingMs: {
    offerToRequest?: number;
    requestToFirstEffect?: number;
    total: number;
  };
}

export type SlackPresentationStateErrorCode =
  | 'identity_conflict'
  | 'invalid_input'
  | 'invalid_transition'
  | 'eligibility_frozen'
  | 'cursor_gap'
  | 'coordinate_conflict'
  | 'terminal_rewrite'
  | 'budget_policy_conflict';

export class SlackPresentationStateError extends NamedError {
  constructor(readonly code: SlackPresentationStateErrorCode, message: string) {
    super(message);
  }
}

interface PresentationRow extends Record<string, unknown> {
  run_id: string;
  binding_generation: number;
  run_fencing_token: number;
  projection_version: number;
  stream_state: SlackPresentationStreamState;
  workspace_id: string;
  channel_id: string;
  message_ts: string | null;
  repair_required: number;
  presentation_json: string;
  created_at: number;
  updated_at: number;
  finalized_at: number | null;
  hard_expires_at: number;
}

interface AppendSlotRow extends Record<string, unknown> {
  workspace_id: string;
  capacity: number;
  interval_ms: number;
  /** When the slot after the last booked one is due (the cell rate's TAT). */
  next_slot_at: number;
  cooldown_until: number | null;
  version: number;
}

interface BudgetRow extends Record<string, unknown> {
  workspace_id: string;
  capacity: number;
  refill_window_ms: number;
  available: number;
  last_refill_at: number;
  cooldown_until: number | null;
  version: number;
  updated_at: number;
}

const PRESENTATION_COLUMNS = `run_id, binding_generation, run_fencing_token,
  projection_version, stream_state, workspace_id, channel_id, message_ts,
  repair_required, presentation_json, created_at, updated_at, finalized_at,
  hard_expires_at`;

export class SlackRunPresentationStoreLogic {
  constructor(
    private readonly db: StateDb,
    private readonly now: () => number = Date.now,
  ) {
    if (!schemaInstallRequired(db)) return;
    db.exec(
      `CREATE TABLE IF NOT EXISTS slack_run_presentations (
        run_id TEXT PRIMARY KEY,
        binding_generation INTEGER NOT NULL,
        run_fencing_token INTEGER NOT NULL,
        projection_version INTEGER NOT NULL,
        stream_state TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        message_ts TEXT,
        repair_required INTEGER NOT NULL,
        presentation_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        finalized_at INTEGER,
        hard_expires_at INTEGER NOT NULL
      )`,
    );
    db.exec(
      `CREATE UNIQUE INDEX IF NOT EXISTS slack_run_presentations_coordinate
       ON slack_run_presentations (workspace_id, channel_id, message_ts)
       WHERE message_ts IS NOT NULL`,
    );
    db.exec(
      `CREATE INDEX IF NOT EXISTS slack_run_presentations_repair
       ON slack_run_presentations (repair_required, updated_at, run_id)`,
    );
    db.exec(
      `CREATE INDEX IF NOT EXISTS slack_run_presentations_finalized_idx
       ON slack_run_presentations (finalized_at, run_id) WHERE finalized_at IS NOT NULL`,
    );
    db.exec(
      `CREATE INDEX IF NOT EXISTS slack_run_presentations_hard_expiry_idx
       ON slack_run_presentations (hard_expires_at, run_id)`,
    );
    db.exec(
      `CREATE TABLE IF NOT EXISTS slack_workspace_append_budgets (
        workspace_id TEXT PRIMARY KEY,
        capacity INTEGER NOT NULL,
        refill_window_ms INTEGER NOT NULL,
        available INTEGER NOT NULL,
        last_refill_at INTEGER NOT NULL,
        cooldown_until INTEGER,
        version INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
    );
    // Booked append slots. The one-token rows above stay as earlier builds
    // wrote them, so a rollback to such a build keeps streaming.
    db.exec(
      `CREATE TABLE IF NOT EXISTS slack_workspace_append_slots (
        workspace_id TEXT PRIMARY KEY,
        capacity INTEGER NOT NULL,
        interval_ms INTEGER NOT NULL,
        next_slot_at INTEGER NOT NULL,
        cooldown_until INTEGER,
        version INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
    );
    db.exec(
      `CREATE TABLE IF NOT EXISTS slack_workspace_activity_status_budgets (
        workspace_id TEXT PRIMARY KEY,
        capacity INTEGER NOT NULL,
        refill_window_ms INTEGER NOT NULL,
        available INTEGER NOT NULL,
        last_refill_at INTEGER NOT NULL,
        cooldown_until INTEGER,
        version INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
    );
    for (const table of Object.values(SLACK_READ_BUDGET_TABLES)) {
      db.exec(
        `CREATE TABLE IF NOT EXISTS ${table} (
          workspace_id TEXT PRIMARY KEY,
          capacity INTEGER NOT NULL,
          refill_window_ms INTEGER NOT NULL,
          available INTEGER NOT NULL,
          last_refill_at INTEGER NOT NULL,
          cooldown_until INTEGER,
          version INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        )`,
      );
    }
    db.exec(
      `CREATE TABLE IF NOT EXISTS slack_presentation_retention_tombstones (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT,
        stream_state TEXT NOT NULL,
        repair_required INTEGER NOT NULL,
        expired_at INTEGER NOT NULL,
        tombstoned_at INTEGER NOT NULL
      )`,
    );
  }

  create(input: SlackRunPresentationCreateInput): SlackRunPresentation {
    validateCreateInput(input);
    return this.db.transaction(() => this.createInTransaction(input));
  }

  /** Composite Slack admission already owns the StateDb transaction. */
  createInTransaction(input: SlackRunPresentationCreateInput): SlackRunPresentation {
    validateCreateInput(input);
    const existing = this.getRow(input.runId);
    if (existing) {
      const presentation = decodePresentation(existing);
      if (!sameCreateIdentity(presentation, input)) {
        throw stateError('identity_conflict', 'Presentation identity is already frozen.');
      }
      return presentation;
    }
    const at = this.now();
    const shared: SlackRunPresentationBase = {
        runId: input.runId,
        turnJobId: input.turnJobId,
        bindingId: input.bindingId,
        workBindingGeneration: input.workBindingGeneration,
        runFencingToken: input.runFencingToken,
        projectionVersion: 1,
        progressiveEligibility: { status: 'pending' },
        root: { ...input.root },
        stream: {
          state: 'absent',
          acknowledgedByteLength: 0,
          slackAppendCursor: 0,
        },
        repairRequired: false,
        createdAt: at,
        updatedAt: at,
    };
    let presentation: SlackRunPresentation;
    if (input.schemaVersion === 3) {
      presentation = {
        ...shared,
        schemaVersion: 3,
        progressiveIntent: { status: 'unresolved' },
        owner: structuredClone(input.owner),
        sessionGeneration: input.sessionGeneration,
        ...(input.currentActivity
          ? { currentActivity: structuredClone(input.currentActivity) }
          : {}),
        activityProjection: { surface: 'unselected', state: 'absent' },
        lifecyclePhase: 'admitted',
        agentSession: { desired: 'processing', acknowledged: 'none' },
        terminalDelivery: { state: 'none' },
        cleanup: { state: 'not_required' },
        ...(input.taskLabels && input.taskLabels.length > 1
          ? { plan: buildPlanV3(input.runId, input.taskLabels) }
          : {}),
        compatibility: { sourceSchemaVersion: 3 },
        repairRequired: true,
      };
    } else {
      const legacyShared = {
        ...shared,
        ...(input.persona ? { persona: { ...input.persona } } : {}),
        ...(input.taskLabels && input.taskLabels.length > 0
          ? { plan: buildPlan(input.runId, input.taskLabels) }
          : {}),
      };
      presentation = input.schemaVersion === 1
        ? {
            ...legacyShared,
            schemaVersion: 1,
            features: {
              progressiveStreaming: input.features?.progressiveStreaming ?? false,
              nativeTasks: input.features?.nativeTasks ?? false,
            },
          }
        : {
            ...legacyShared,
            schemaVersion: 2,
            progressiveIntent: { status: 'unresolved' },
          };
    }
    this.db.run(
        `INSERT INTO slack_run_presentations (
          run_id, binding_generation, run_fencing_token, projection_version,
          stream_state, workspace_id, channel_id, message_ts, repair_required,
          presentation_json, created_at, updated_at, finalized_at, hard_expires_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, NULL, ?)`,
        presentation.runId,
        presentation.workBindingGeneration,
        presentation.runFencingToken,
        presentation.projectionVersion,
        presentation.stream.state,
        presentation.root.workspaceId,
        presentation.root.channelId,
        presentation.repairRequired ? 1 : 0,
        JSON.stringify(presentation),
        at,
        at,
        at + SLACK_PRESENTATION_RETENTION_MS,
    );
    return presentation;
  }

  get(runId: string): SlackRunPresentation | undefined {
    validateId(runId, 'Run id');
    const row = this.getRow(runId);
    return row ? decodePresentation(row) : undefined;
  }

  /**
   * Store another owner's copy of a presentation verbatim, unless this store
   * already holds the same or a later projection. A thread runner imports the
   * state store's row when it takes a turn over and keeps the authoritative
   * copy from then on; it writes lifecycle changes back here so readers of the
   * shared store (Admin views, the thread generation fence) stay current.
   * Returns whether the row was written.
   */
  putSnapshot(snapshot: SlackRunPresentation): boolean {
    validateId(snapshot?.runId, 'Run id');
    const current = this.getRow(snapshot.runId);
    if (current && current.projection_version >= snapshot.projectionVersion) return false;
    const finalizedAt = snapshot.stream?.state === 'finalized'
      ? current?.finalized_at ?? snapshot.updatedAt
      : null;
    // Validate exactly as a stored row is read back.
    const presentation = decodePresentation({
      run_id: snapshot.runId,
      binding_generation: snapshot.workBindingGeneration,
      run_fencing_token: snapshot.runFencingToken,
      projection_version: snapshot.projectionVersion,
      stream_state: snapshot.stream?.state,
      workspace_id: snapshot.root?.workspaceId,
      channel_id: snapshot.root?.channelId,
      message_ts: snapshot.stream?.messageTs ?? null,
      repair_required: snapshot.repairRequired ? 1 : 0,
      presentation_json: JSON.stringify(snapshot),
    } as PresentationRow);
    this.db.run(
      `INSERT INTO slack_run_presentations (
        run_id, binding_generation, run_fencing_token, projection_version,
        stream_state, workspace_id, channel_id, message_ts, repair_required,
        presentation_json, created_at, updated_at, finalized_at, hard_expires_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(run_id) DO UPDATE SET
        run_fencing_token = excluded.run_fencing_token,
        projection_version = excluded.projection_version,
        stream_state = excluded.stream_state,
        message_ts = excluded.message_ts,
        repair_required = excluded.repair_required,
        presentation_json = excluded.presentation_json,
        updated_at = excluded.updated_at,
        finalized_at = excluded.finalized_at`,
      presentation.runId,
      presentation.workBindingGeneration,
      presentation.runFencingToken,
      presentation.projectionVersion,
      presentation.stream.state,
      presentation.root.workspaceId,
      presentation.root.channelId,
      presentation.stream.messageTs ?? null,
      presentation.repairRequired ? 1 : 0,
      JSON.stringify(presentation),
      presentation.createdAt,
      presentation.updatedAt,
      finalizedAt,
      presentation.createdAt + SLACK_PRESENTATION_RETENTION_MS,
    );
    return true;
  }

  /** Deterministic compatibility read. It never rewrites the stored row. */
  getV3(runId: string): SlackRunPresentationV3 | undefined {
    const presentation = this.get(runId);
    return presentation ? upgradeSlackRunPresentation(presentation) : undefined;
  }

  /**
   * Exact durable generation fence for shared lifecycle effects in one Slack
   * thread: a turn counts once it has shown or intended a Slack effect, so one
   * that only queued (or closed without running) never fences an older turn.
   */
  getLatestThreadSessionGeneration(
    root: Pick<SlackPresentationRoot, 'workspaceId' | 'channelId' | 'threadTs'>,
  ): number | undefined {
    validateId(root.workspaceId, 'Workspace id');
    validateId(root.channelId, 'Channel id');
    validateSlackTimestamp(root.threadTs, 'Slack root timestamp');
    const row = this.db.get(
      `SELECT MAX(CAST(json_extract(presentation_json, '$.sessionGeneration') AS INTEGER))
         AS session_generation
       FROM slack_run_presentations
       WHERE workspace_id = ? AND channel_id = ?
         AND json_extract(presentation_json, '$.schemaVersion') = 3
         AND json_extract(presentation_json, '$.root.threadTs') = ?
         AND (
           json_extract(presentation_json, '$.lifecyclePhase')
             IN ('active', 'terminal_intended', 'recovery_required')
           OR json_extract(presentation_json, '$.terminalDelivery.state') = 'intended'
           OR json_extract(presentation_json, '$.activityProjection.surface') <> 'unselected'
           OR json_type(presentation_json, '$.agentSession.operation') IS NOT NULL
           OR json_extract(presentation_json, '$.stream.state') <> 'absent'
         )`,
      root.workspaceId,
      root.channelId,
      root.threadTs,
    );
    if (row?.session_generation === null || row?.session_generation === undefined) {
      return undefined;
    }
    const generation = Number(row.session_generation);
    validatePositiveInteger(generation, 'Session generation');
    return generation;
  }

  /**
   * Installation owner only. In one synchronous transaction the caller
   * checks the original held turn and response, claims its delivery lease,
   * advances the presentation fence and records the pending answer. Stage
   * that first post before claiming delivery. Any refusal must abort the
   * entire transaction. Use the attached installation handle and one
   * fixed clock for all three writes. A staged projection alone never
   * permits a send.
   */
  stageWorkspacePost(input: {
    original: SlackRunPresentationV3;
    operationId: string;
    runFencingToken: number;
    leaseOwner: string;
    leaseUntil: number;
    authorityEpoch: number;
  }): SlackRunPresentationV3 {
    return this.db.transaction(() => {
      const { original, operationId, runFencingToken, leaseOwner, leaseUntil, authorityEpoch } = input;
      const at = this.now();
      requireV3(original);
      validateId(original.runId, 'Run id');
      validateId(leaseOwner, 'Delivery lease owner');
      validatePositiveInteger(leaseUntil, 'Delivery lease deadline');
      validatePositiveInteger(authorityEpoch, 'Authority epoch');
      validatePositiveInteger(original.projectionVersion, 'Projection version');
      validatePositiveInteger(original.workBindingGeneration, 'Work binding generation');
      validateNonNegativeInteger(at, 'Staging time');
      if (this.db.schema !== 'attach' || leaseUntil <= at || runFencingToken !== 2 ||
          (original.runFencingToken !== 0 && original.runFencingToken !== 1) ||
          !Number.isSafeInteger(original.projectionVersion + 3) ||
          original.updatedAt < original.createdAt || original.updatedAt > at ||
          !allowsFirstWorkspacePost(original, operationId)) {
        throw stateError('invalid_transition', 'The original presentation cannot start a workspace post.');
      }
      // Reproduce both ordinary transitions at the transaction's fixed
      // clock. Matching just the version could accept a different terminal,
      // owner, thread, activity or plan at the same fence.
      const advanced = nextPresentation(original, { kind: 'advance_run_fence', runFencingToken }, at);
      const expected = nextPresentation(advanced, {
        kind: 'record_terminal_delivery_intent', operationId, result: 'answer',
      }, at);
      const row = this.getRow(original.runId);
      if (!row || !isDeepStrictEqual(decodePresentation(row), expected) ||
          this.getLatestThreadSessionGeneration(original.root) !== original.sessionGeneration) {
        throw stateError('identity_conflict', 'The workspace post no longer owns this presentation.');
      }

      requireV3(expected);
      // Use the existing non-streaming terminal transition. It records
      // intent only. The actual method belongs to the Work delivery.
      const next = nextPresentation(expected, { kind: 'mark_file_share_intent' }, at);
      requireV3(next);
      const updated = this.db.run(
        `UPDATE slack_run_presentations
         SET projection_version = ?, stream_state = 'fallback', presentation_json = ?
         WHERE run_id = ? AND binding_generation = ? AND run_fencing_token = ?
           AND projection_version = ? AND stream_state = 'absent' AND message_ts IS NULL
           AND finalized_at IS NULL AND hard_expires_at > ? AND repair_required = 1
           AND created_at = ? AND updated_at = ? AND presentation_json = ?
           AND EXISTS (
             SELECT 1 FROM runs r JOIN bindings b ON b.id = r.binding_id
             JOIN works w ON w.id = b.work_id AND w.id = r.work_id
             WHERE r.id = ? AND r.binding_id = ? AND b.generation = ?
               AND b.adapter_kind = 'slack' AND b.lifecycle = 'active' AND w.lifecycle = 'open'
               AND r.execution_authority = 'ledger' AND r.coordinator_kind = 'interactive'
               AND r.status = 'response_ready' AND r.delivery_status = 'not_ready'
               AND r.delivery_attempt_id IS NULL AND r.authority_epoch = ?
               AND r.fencing_token = ? AND r.lease_owner = ? AND r.lease_until = ?
           )`,
        next.projectionVersion, JSON.stringify(next),
        original.runId, original.workBindingGeneration, runFencingToken, expected.projectionVersion,
        at, original.createdAt, at, row.presentation_json,
        original.runId, original.bindingId, original.workBindingGeneration,
        authorityEpoch, runFencingToken, leaseOwner, leaseUntil,
      );
      if (updated.changes !== 1 || !isDeepStrictEqual(this.get(original.runId), next)) {
        throw stateError('identity_conflict', 'The workspace delivery lease or presentation changed.');
      }
      return next;
    });
  }

  transition(input: SlackPresentationTransitionInput): SlackPresentationTransitionResult {
    validateTransitionInput(input);
    return this.db.transaction(() => {
      const row = this.getRow(input.runId);
      if (!row) return { outcome: 'missing' };
      if (
        row.binding_generation !== input.workBindingGeneration ||
        row.run_fencing_token !== input.runFencingToken ||
        row.projection_version !== input.expectedProjectionVersion ||
        row.stream_state !== input.expectedStreamState
      ) {
        return { outcome: 'stale' };
      }
      const current = decodePresentation(row);
      const at = this.now();
      const next = nextPresentation(current, input.mutation, at);

      if (next.stream.messageTs && next.stream.messageTs !== current.stream.messageTs) {
        const conflict = this.db.get(
          `SELECT run_id FROM slack_run_presentations
           WHERE workspace_id = ? AND channel_id = ? AND message_ts = ? AND run_id <> ?`,
          next.root.workspaceId,
          next.root.channelId,
          next.stream.messageTs,
          next.runId,
        );
        if (conflict) {
          throw stateError('coordinate_conflict', 'Slack coordinate belongs to another Run.');
        }
      }

      const finalizedAt = next.stream.state === 'finalized'
        ? (row.finalized_at ?? at)
        : row.finalized_at;
      const updated = this.db.run(
        `UPDATE slack_run_presentations
         SET run_fencing_token = ?, projection_version = ?, stream_state = ?,
             message_ts = ?, repair_required = ?, presentation_json = ?,
             updated_at = ?, finalized_at = ?
         WHERE run_id = ? AND binding_generation = ? AND run_fencing_token = ?
           AND projection_version = ? AND stream_state = ?`,
        next.runFencingToken,
        next.projectionVersion,
        next.stream.state,
        next.stream.messageTs ?? null,
        next.repairRequired ? 1 : 0,
        JSON.stringify(next),
        at,
        finalizedAt,
        input.runId,
        input.workBindingGeneration,
        input.runFencingToken,
        input.expectedProjectionVersion,
        input.expectedStreamState,
      );
      if (updated.changes !== 1) return { outcome: 'stale' };
      return { outcome: 'applied', presentation: next };
    });
  }

  /**
   * Close the presentation of a Run whose turn never started: a stop dropped
   * it before it ran (KTD3). Nothing was shown for it, so it settles with no
   * Slack effect, through existing transitions only, which any release reads
   * as settled: its shared effects are superseded (the stopped run's ending
   * owns the thread's Agent Session), its terminal is abandoned and its
   * lifecycle is settled. Its admitted activity, never projected, is dropped,
   * so no pending receipt keeps it marked for repair. A presentation that
   * showed anything is left as it is; one already closed is returned again.
   */
  settleUnstarted(runId: string): SlackRunPresentation | undefined {
    validateId(runId, 'Run id');
    return this.db.transaction(() => {
      const row = this.getRow(runId);
      if (!row) return undefined;
      const current = decodePresentation(row);
      if (current.schemaVersion !== 3 || !presentationUnstarted(current)) return current;
      const at = this.now();
      const operationId = `terminal_${createHash('sha256')
        .update(`${runId}:unstarted`).digest('hex').slice(0, 24)}`;
      const mutations: SlackPresentationMutation[] = [
        { kind: 'supersede_shared_repair_effects' },
        { kind: 'record_terminal_delivery_intent', operationId, result: 'failure' },
        { kind: 'abandon_terminal_delivery', operationId },
        { kind: 'set_lifecycle_phase', phase: 'settled' },
      ];
      let next: SlackRunPresentation = current;
      for (const mutation of mutations) next = applyMutation(next, mutation, at);
      requireV3(next);
      delete next.currentActivity;
      next.repairRequired = v3RepairRequired(next);
      next.projectionVersion = current.projectionVersion + 1;
      next.updatedAt = at;
      const updated = this.db.run(
        `UPDATE slack_run_presentations
         SET projection_version = ?, repair_required = ?, presentation_json = ?, updated_at = ?
         WHERE run_id = ? AND projection_version = ?`,
        next.projectionVersion,
        next.repairRequired ? 1 : 0,
        JSON.stringify(next),
        at,
        runId,
        current.projectionVersion,
      );
      return updated.changes === 1 ? next : current;
    });
  }

  listRepairRequired(limit = 50): SlackRunPresentation[] {
    const boundedLimit = boundedLimitValue(limit);
    return (this.db.all(
      `SELECT ${PRESENTATION_COLUMNS} FROM slack_run_presentations
       WHERE repair_required = 1 ORDER BY updated_at ASC, run_id ASC LIMIT ?`,
      boundedLimit,
    ) as PresentationRow[]).map(decodePresentation);
  }

  /**
   * Rows whose acknowledged V3 terminal can be repaired without replaying it.
   * `skipRunnerOwned` (the shared state store, whose database also holds
   * `turn_jobs`) leaves rows of turns a thread runner executes to that runner,
   * which repairs its own authoritative copy.
   */
  listAutoRepairableV3(
    limit = 50,
    options: { skipRunnerOwned?: boolean } = {},
  ): SlackRunPresentationV3[] {
    const boundedLimit = boundedLimitValue(limit);
    return (this.db.all(
      `SELECT ${PRESENTATION_COLUMNS} FROM slack_run_presentations
       WHERE repair_required = 1
         AND json_extract(presentation_json, '$.schemaVersion') = 3
         ${options.skipRunnerOwned ? `AND NOT EXISTS (
           SELECT 1 FROM turn_jobs
           WHERE turn_jobs.id = json_extract(presentation_json, '$.turnJobId')
             AND turn_jobs.executor IN ('runner', 'handoff')
         )` : ''}
         AND (
           (
             json_extract(presentation_json, '$.terminalDelivery.state') = 'intended'
             AND json_extract(presentation_json, '$.terminalDelivery.operation.certainty') = 'acknowledged'
           )
           OR json_extract(presentation_json, '$.terminalDelivery.state') = 'abandoned'
         )
         AND (
           json_extract(presentation_json, '$.lifecyclePhase') <> 'settled'
           OR json_extract(presentation_json, '$.continuations.state') = 'active'
           OR
           (
             json_type(presentation_json, '$.agentSession.disposition') IS NULL
             AND (
               json_type(presentation_json, '$.agentSession.operation') IS NULL
               OR json_extract(presentation_json, '$.agentSession.operation.certainty') = 'failed'
             )
           )
           OR (
             json_extract(presentation_json, '$.activityProjection.state') = 'visible'
             AND json_type(presentation_json, '$.cleanup.disposition') IS NULL
             AND (
               json_extract(presentation_json, '$.cleanup.state') = 'not_required'
               OR json_extract(presentation_json, '$.cleanup.operation.certainty') = 'failed'
             )
           )
         )
       ORDER BY updated_at ASC, run_id ASC LIMIT ?`,
      boundedLimit,
    ) as PresentationRow[]).map(decodePresentation).filter(
      (presentation): presentation is SlackRunPresentationV3 => presentation.schemaVersion === 3,
    );
  }

  /**
   * Book the workspace's next `chat.appendStream` slot. The budget is a
   * generic cell rate: slots are `refillWindowMs` apart, and up to
   * `capacity` may be taken at once after a quiet period. A slot free now
   * is `reserved`; the next free slot within the booking horizon is
   * `scheduled`, in arrival order; beyond it the answer is `exhausted`.
   * `last_refill_at` holds the theoretical time after the last booked slot.
   */
  reserveAppend(
    workspaceId: string,
    policy: SlackAppendBudgetPolicy = DEFAULT_SLACK_APPEND_BUDGET,
  ): SlackAppendBooking {
    validateId(workspaceId, 'Workspace id');
    validateBudgetPolicy(policy);
    return this.db.transaction(() => {
      const at = this.now();
      const row = this.appendSlotRow(workspaceId, policy, at);
      if (row.cooldown_until !== null && row.cooldown_until > at) {
        return {
          outcome: 'cooldown',
          retryAt: row.cooldown_until,
          budgetVersion: row.version,
        };
      }
      const interval = row.interval_ms;
      const burst = (row.capacity - 1) * interval;
      const theoretical = Math.max(row.next_slot_at, at);
      const slotAt = Math.max(at, theoretical - burst);
      if (slotAt - at > SLACK_APPEND_BOOKING_HORIZON_MS) {
        return {
          outcome: 'exhausted',
          retryAt: slotAt - SLACK_APPEND_BOOKING_HORIZON_MS,
          budgetVersion: row.version,
        };
      }
      const nextVersion = row.version + 1;
      this.db.run(
        `UPDATE slack_workspace_append_slots
         SET next_slot_at = ?, cooldown_until = NULL, version = ?, updated_at = ?
         WHERE workspace_id = ? AND version = ?`,
        theoretical + interval,
        nextVersion,
        at,
        workspaceId,
        row.version,
      );
      return slotAt > at
        ? { outcome: 'scheduled', at: slotAt, budgetVersion: nextVersion }
        : { outcome: 'reserved', budgetVersion: nextVersion };
    });
  }

  /**
   * When the workspace's shared append cooldown ends, if it has one. A stream
   * checks it after waiting for a booked slot: a Slack rate limit that
   * arrived meanwhile applies to slots booked before it too.
   */
  appendCooldownUntil(workspaceId: string): number | undefined {
    validateId(workspaceId, 'Workspace id');
    const row = this.db.get(
      'SELECT cooldown_until FROM slack_workspace_append_slots WHERE workspace_id = ?',
      workspaceId,
    );
    const until = row?.cooldown_until;
    return typeof until === 'number' && until > this.now() ? until : undefined;
  }

  reserveActivityStatus(
    workspaceId: string,
    policy: SlackAppendBudgetPolicy = DEFAULT_SLACK_ACTIVITY_STATUS_BUDGET,
  ): SlackAppendReservation {
    return this.reserveBudget(
      'slack_workspace_activity_status_budgets',
      workspaceId,
      policy,
    );
  }

  applyAppendCooldown(
    workspaceId: string,
    retryAfterMs: number,
    policy: SlackAppendBudgetPolicy = DEFAULT_SLACK_APPEND_BUDGET,
  ): { cooldownUntil: number; budgetVersion: number } {
    validateId(workspaceId, 'Workspace id');
    validateBudgetPolicy(policy);
    if (!Number.isSafeInteger(retryAfterMs) || retryAfterMs < 1 || retryAfterMs > 15 * 60_000) {
      throw stateError('invalid_input', 'Slack retry delay is invalid.');
    }
    return this.db.transaction(() => {
      const at = this.now();
      const row = this.appendSlotRow(workspaceId, policy, at);
      const cooldownUntil = Math.max(row.cooldown_until ?? 0, at + retryAfterMs);
      const budgetVersion = row.version + 1;
      // No slot is booked inside the cooldown: later bookings start after it.
      this.db.run(
        `UPDATE slack_workspace_append_slots
         SET cooldown_until = ?, next_slot_at = ?, version = ?, updated_at = ?
         WHERE workspace_id = ? AND version = ?`,
        cooldownUntil,
        Math.max(row.next_slot_at, cooldownUntil),
        budgetVersion,
        at,
        workspaceId,
        row.version,
      );
      // An earlier build still running during a rollout reads its own row.
      this.db.run(
        `UPDATE slack_workspace_append_budgets
         SET cooldown_until = MAX(COALESCE(cooldown_until, 0), ?), version = version + 1,
             updated_at = ?
         WHERE workspace_id = ?`,
        cooldownUntil,
        at,
        workspaceId,
      );
      return { cooldownUntil, budgetVersion };
    });
  }

  applyActivityStatusCooldown(
    workspaceId: string,
    retryAfterMs: number,
    policy: SlackAppendBudgetPolicy = DEFAULT_SLACK_ACTIVITY_STATUS_BUDGET,
  ): { cooldownUntil: number; budgetVersion: number } {
    return this.applyBudgetCooldown(
      'slack_workspace_activity_status_budgets',
      workspaceId,
      retryAfterMs,
      policy,
    );
  }

  /** One Slack history read for the workspace, per method. */
  reserveSlackRead(
    workspaceId: string,
    method: SlackReadMethod,
    policy: SlackAppendBudgetPolicy = DEFAULT_SLACK_READ_BUDGET,
  ): SlackAppendReservation {
    return this.reserveBudget(slackReadBudgetTable(method), workspaceId, policy);
  }

  /** A Slack rate limit on a history read holds every reader of the workspace. */
  applySlackReadCooldown(
    workspaceId: string,
    method: SlackReadMethod,
    retryAfterMs: number,
    policy: SlackAppendBudgetPolicy = DEFAULT_SLACK_READ_BUDGET,
  ): { cooldownUntil: number; budgetVersion: number } {
    return this.applyBudgetCooldown(
      slackReadBudgetTable(method),
      workspaceId,
      retryAfterMs,
      policy,
    );
  }

  maintain(limit = 100): { finalizedPurged: number; expiredTombstoned: number } {
    const boundedLimit = boundedLimitValue(limit);
    return this.db.transaction(() => {
      const at = this.now();
      const finalized = this.db.all(
        `SELECT run_id FROM slack_run_presentations
         WHERE finalized_at IS NOT NULL AND finalized_at <= ?
         ORDER BY finalized_at ASC, run_id ASC LIMIT ?`,
        at - SLACK_PRESENTATION_FINALIZED_TTL_MS,
        boundedLimit,
      );
      for (const row of finalized) {
        this.db.run('DELETE FROM slack_run_presentations WHERE run_id = ?', String(row.run_id));
      }
      const remaining = boundedLimit - finalized.length;
      if (remaining <= 0) {
        return { finalizedPurged: finalized.length, expiredTombstoned: 0 };
      }
      const expired = this.db.all(
        `SELECT run_id, stream_state, repair_required, hard_expires_at
         FROM slack_run_presentations
         WHERE hard_expires_at <= ?
         ORDER BY hard_expires_at ASC, run_id ASC LIMIT ?`,
        at,
        remaining,
      );
      for (const row of expired) {
        this.db.run(
          `INSERT INTO slack_presentation_retention_tombstones (
            stream_state, repair_required, expired_at, tombstoned_at
          ) VALUES (?, ?, ?, ?)`,
          String(row.stream_state),
          Number(row.repair_required),
          Number(row.hard_expires_at),
          at,
        );
        this.db.run('DELETE FROM slack_run_presentations WHERE run_id = ?', String(row.run_id));
      }
      return {
        finalizedPurged: finalized.length,
        expiredTombstoned: expired.length,
      };
    });
  }

  listRetentionTombstones(limit = 50): SlackPresentationRetentionTombstone[] {
    return this.db.all(
      `SELECT stream_state, repair_required, expired_at, tombstoned_at
       FROM slack_presentation_retention_tombstones
       ORDER BY sequence ASC LIMIT ?`,
      boundedLimitValue(limit),
    ).map((row) => ({
      streamState: parseStreamState(row.stream_state),
      repairRequired: Number(row.repair_required) === 1,
      expiredAt: Number(row.expired_at),
      tombstonedAt: Number(row.tombstoned_at),
    }));
  }

  summarize(workspaceId: string, limit = 10_000): SlackPresentationSummary {
    validateId(workspaceId, 'Workspace id');
    const bounded = Math.min(10_000, Math.max(1, Math.floor(limit)));
    const total = Number(this.db.get(
      'SELECT COUNT(*) AS count FROM slack_run_presentations WHERE workspace_id = ?',
      workspaceId,
    )?.count ?? 0);
    const rows = this.db.all(
      `SELECT presentation_json FROM slack_run_presentations
       WHERE workspace_id = ? ORDER BY updated_at DESC, run_id DESC LIMIT ?`,
      workspaceId,
      bounded,
    );
    const summary: SlackPresentationSummary = {
      workspaceId,
      total,
      truncated: total > rows.length,
      streamStates: {},
      eligibility: {},
      outcomes: {},
      degradations: {},
      offers: {},
      intents: {},
      policyOutcomes: {},
      acceptedBytes: { total: 0, max: 0 },
      latencyMs: {
        offerToRequest: emptyLatencySummary(),
        requestToFirstEffect: emptyLatencySummary(),
        total: emptyLatencySummary(),
      },
    };
    const offerToRequest: number[] = [];
    const requestToFirstEffect: number[] = [];
    const totalLatency: number[] = [];
    for (const row of rows) {
      const presentation = JSON.parse(String(row.presentation_json)) as SlackRunPresentation;
      increment(summary.streamStates, presentation.stream.state);
      const eligibility = presentation.progressiveEligibility.status === 'pending'
        ? 'pending'
        : presentation.progressiveEligibility.allowed
          ? `allowed:${presentation.progressiveEligibility.reason}`
          : `denied:${presentation.progressiveEligibility.reason}`;
      increment(summary.eligibility, eligibility);
      increment(summary.outcomes, presentation.stream.presentationOutcome ?? 'pending');
      increment(summary.degradations, presentation.stream.degradationReason ?? 'none');
      increment(summary.offers, presentationOffer(presentation));
      increment(summary.intents, presentationIntent(presentation));
      increment(summary.policyOutcomes, presentationPolicyOutcome(presentation));
      summary.acceptedBytes.total += presentation.stream.acknowledgedByteLength;
      summary.acceptedBytes.max = Math.max(
        summary.acceptedBytes.max,
        presentation.stream.acknowledgedByteLength,
      );
      collectPresentationLatencies(
        presentation,
        offerToRequest,
        requestToFirstEffect,
        totalLatency,
      );
    }
    summary.latencyMs.offerToRequest = summarizeLatency(offerToRequest);
    summary.latencyMs.requestToFirstEffect = summarizeLatency(requestToFirstEffect);
    summary.latencyMs.total = summarizeLatency(totalLatency);
    return summary;
  }

  private getRow(runId: string): PresentationRow | undefined {
    return this.db.get(
      `SELECT ${PRESENTATION_COLUMNS} FROM slack_run_presentations WHERE run_id = ?`,
      runId,
    ) as PresentationRow | undefined;
  }

  /** The workspace's slot row, created or moved to the current policy. */
  private appendSlotRow(
    workspaceId: string,
    policy: SlackAppendBudgetPolicy,
    at: number,
  ): AppendSlotRow {
    const read = () => this.db.get(
      `SELECT workspace_id, capacity, interval_ms, next_slot_at, cooldown_until, version
       FROM slack_workspace_append_slots WHERE workspace_id = ?`,
      workspaceId,
    ) as AppendSlotRow | undefined;
    let row = read();
    if (!row) {
      this.db.run(
        `INSERT INTO slack_workspace_append_slots (
          workspace_id, capacity, interval_ms, next_slot_at, cooldown_until, version, updated_at
        ) VALUES (?, ?, ?, ?, NULL, 0, ?)`,
        workspaceId,
        policy.capacity,
        policy.refillWindowMs,
        at,
        at,
      );
      row = read()!;
    }
    if (row.capacity !== policy.capacity || row.interval_ms !== policy.refillWindowMs) {
      this.db.run(
        `UPDATE slack_workspace_append_slots
         SET capacity = ?, interval_ms = ?, version = version + 1, updated_at = ?
         WHERE workspace_id = ?`,
        policy.capacity,
        policy.refillWindowMs,
        at,
        workspaceId,
      );
      row = read()!;
    }
    return row;
  }

  private reserveBudget(
    table: SlackNamedBudgetTable,
    workspaceId: string,
    policy: SlackAppendBudgetPolicy,
  ): SlackAppendReservation {
    validateId(workspaceId, 'Workspace id');
    validateBudgetPolicy(policy);
    return this.db.transaction(() => {
      const at = this.now();
      let row = this.getNamedBudget(table, workspaceId);
      if (!row) {
        this.db.run(
          `INSERT INTO ${table} (
            workspace_id, capacity, refill_window_ms, available, last_refill_at,
            cooldown_until, version, updated_at
          ) VALUES (?, ?, ?, ?, ?, NULL, 0, ?)`,
          workspaceId,
          policy.capacity,
          policy.refillWindowMs,
          policy.capacity,
          at,
          at,
        );
        row = this.getNamedBudget(table, workspaceId)!;
      }
      assertBudgetPolicy(row, policy);
      if (row.cooldown_until !== null && row.cooldown_until > at) {
        return {
          outcome: 'cooldown',
          retryAt: row.cooldown_until,
          budgetVersion: row.version,
        };
      }
      const elapsedWindows = Math.floor((at - row.last_refill_at) / row.refill_window_ms);
      const available = elapsedWindows > 0
        ? Math.min(row.capacity, row.available + elapsedWindows)
        : row.available;
      const refillAt = elapsedWindows > 0
        ? row.last_refill_at + elapsedWindows * row.refill_window_ms
        : row.last_refill_at;
      if (available <= 0) {
        return {
          outcome: 'exhausted',
          retryAt: refillAt + row.refill_window_ms,
          budgetVersion: row.version,
        };
      }
      const nextVersion = row.version + 1;
      this.db.run(
        `UPDATE ${table}
         SET available = ?, last_refill_at = ?, cooldown_until = NULL,
             version = ?, updated_at = ?
         WHERE workspace_id = ? AND version = ?`,
        available - 1,
        refillAt,
        nextVersion,
        at,
        workspaceId,
        row.version,
      );
      return { outcome: 'reserved', budgetVersion: nextVersion };
    });
  }

  private applyBudgetCooldown(
    table: SlackNamedBudgetTable,
    workspaceId: string,
    retryAfterMs: number,
    policy: SlackAppendBudgetPolicy,
  ): { cooldownUntil: number; budgetVersion: number } {
    validateId(workspaceId, 'Workspace id');
    validateBudgetPolicy(policy);
    if (!Number.isSafeInteger(retryAfterMs) || retryAfterMs < 1 || retryAfterMs > 15 * 60_000) {
      throw stateError('invalid_input', 'Slack retry delay is invalid.');
    }
    return this.db.transaction(() => {
      const at = this.now();
      let row = this.getNamedBudget(table, workspaceId);
      if (!row) {
        this.db.run(
          `INSERT INTO ${table} (
            workspace_id, capacity, refill_window_ms, available, last_refill_at,
            cooldown_until, version, updated_at
          ) VALUES (?, ?, ?, ?, ?, NULL, 0, ?)`,
          workspaceId,
          policy.capacity,
          policy.refillWindowMs,
          policy.capacity,
          at,
          at,
        );
        row = this.getNamedBudget(table, workspaceId)!;
      }
      assertBudgetPolicy(row, policy);
      const cooldownUntil = Math.max(row.cooldown_until ?? 0, at + retryAfterMs);
      const budgetVersion = row.version + 1;
      this.db.run(
        `UPDATE ${table}
         SET cooldown_until = ?, version = ?, updated_at = ?
         WHERE workspace_id = ? AND version = ?`,
        cooldownUntil,
        budgetVersion,
        at,
        workspaceId,
        row.version,
      );
      return { cooldownUntil, budgetVersion };
    });
  }

  private getNamedBudget(
    table: SlackNamedBudgetTable,
    workspaceId: string,
  ): BudgetRow | undefined {
    return this.db.get(
      `SELECT workspace_id, capacity, refill_window_ms, available,
              last_refill_at, cooldown_until, version, updated_at
       FROM ${table} WHERE workspace_id = ?`,
      workspaceId,
    ) as BudgetRow | undefined;
  }
}

/** `mutation` applied to `current` at `at`: the next version, as a transition stores it. */
function nextPresentation(
  current: SlackRunPresentation,
  mutation: SlackPresentationMutation,
  at: number,
): SlackRunPresentation {
  const next = applyMutation(current, mutation, at);
  if (next.schemaVersion === 3) next.repairRequired = v3RepairRequired(next);
  next.projectionVersion = current.projectionVersion + 1;
  next.updatedAt = at;
  return next;
}

/**
 * A transition of a copy held apart from any store, with the checks and the
 * next version the store's `transition` makes. A copy cannot check a Slack
 * coordinate against other Runs, so a transition that sets one is stale.
 */
export function transitionPresentationCopy(
  current: SlackRunPresentation,
  input: SlackPresentationTransitionInput,
  at: number,
): SlackPresentationTransitionResult {
  validateTransitionInput(input);
  if (input.runId !== current.runId) return { outcome: 'missing' };
  if (
    current.workBindingGeneration !== input.workBindingGeneration ||
    current.runFencingToken !== input.runFencingToken ||
    current.projectionVersion !== input.expectedProjectionVersion ||
    current.stream.state !== input.expectedStreamState
  ) {
    return { outcome: 'stale' };
  }
  const next = nextPresentation(current, input.mutation, at);
  return next.stream.messageTs === current.stream.messageTs
    ? { outcome: 'applied', presentation: next }
    : { outcome: 'stale' };
}

function applyMutation(
  current: SlackRunPresentation,
  mutation: SlackPresentationMutation,
  at: number,
): SlackRunPresentation {
  const next = structuredClone(current);
  switch (mutation.kind) {
    case 'upgrade_to_v3':
      if (current.schemaVersion === 3) {
        throw stateError('terminal_rewrite', 'Presentation is already V3.');
      }
      return upgradeSlackRunPresentation(current);
    case 'freeze_progressive_eligibility':
      if (current.progressiveEligibility.status !== 'pending') {
        throw stateError('eligibility_frozen', 'Progressive eligibility is already frozen.');
      }
      if (mutation.eligibility.allowed && !isAllowedProgressiveReason(mutation.eligibility.reason)) {
        throw stateError('invalid_input', 'Allowed progressive eligibility requires safe release.');
      }
      if (!mutation.eligibility.allowed && isAllowedProgressiveReason(mutation.eligibility.reason)) {
        throw stateError('invalid_input', 'Denied progressive eligibility requires a closed reason.');
      }
      next.progressiveEligibility = {
        status: 'frozen',
        ...mutation.eligibility,
      };
      next.telemetry = { ...current.telemetry, eligibilityDecidedAt: at };
      return next;
    case 'advance_run_fence':
      if (!Number.isSafeInteger(mutation.runFencingToken) ||
          mutation.runFencingToken <= current.runFencingToken) {
        throw stateError('invalid_input', 'Run fence must advance monotonically.');
      }
      if (!['absent', 'reconciling', 'unknown'].includes(current.stream.state)) {
        throw stateError('invalid_transition', 'An active Slack effect blocks fence advancement.');
      }
      next.runFencingToken = mutation.runFencingToken;
      return next;
    case 'progressive_intent_candidate':
      requireProgressiveIntent(current);
      requireProgressiveIntentState(current, 'unresolved');
      validateId(mutation.toolCallId, 'Progressive intent tool call id');
      (next as SlackRunPresentationV2 | SlackRunPresentationV3).progressiveIntent = {
        status: 'pending',
        toolCallId: mutation.toolCallId,
      };
      return next;
    case 'progressive_intent_requested':
      requireProgressiveIntent(current);
      requireProgressiveIntentState(current, 'pending');
      validateId(mutation.toolCallId, 'Progressive intent tool call id');
      if (current.progressiveIntent.toolCallId !== mutation.toolCallId) {
        throw stateError('identity_conflict', 'Progressive intent result does not match its call.');
      }
      (next as SlackRunPresentationV2 | SlackRunPresentationV3).progressiveIntent = {
        status: 'requested',
        toolCallId: mutation.toolCallId,
        requestedAt: at,
      };
      return next;
    case 'progressive_intent_not_requested':
      requireProgressiveIntent(current);
      requireProgressiveIntentState(current, 'unresolved');
      (next as SlackRunPresentationV2 | SlackRunPresentationV3).progressiveIntent = {
        status: 'not_requested',
        decidedAt: at,
      };
      return next;
    case 'progressive_intent_denied':
      requireProgressiveIntent(current);
      if (current.progressiveIntent.status === 'not_requested' ||
          current.progressiveIntent.status === 'denied') {
        throw stateError('terminal_rewrite', 'Progressive intent is already terminal.');
      }
      if (!isProgressiveIntentDenialReason(mutation.reason)) {
        throw stateError('invalid_input', 'Progressive intent denial reason is invalid.');
      }
      (next as SlackRunPresentationV2 | SlackRunPresentationV3).progressiveIntent = {
        status: 'denied',
        reason: mutation.reason,
        decidedAt: at,
      };
      return next;
    case 'stream_start_intent':
      requireState(current, 'absent');
      next.stream.state = 'starting';
      next.repairRequired = true;
      return next;
    case 'stream_started':
      requireState(current, 'starting');
      validateSlackTimestamp(mutation.messageTs, 'Slack stream coordinate');
      validateId(mutation.flue.instanceId, 'Flue instance id');
      validateId(mutation.flue.submissionId, 'Flue submission id');
      if (mutation.flue.messageId !== undefined) validateId(mutation.flue.messageId, 'Flue message id');
      next.stream.state = 'streaming';
      next.stream.messageTs = mutation.messageTs;
      next.stream.flue = { ...mutation.flue };
      next.repairRequired = false;
      return next;
    case 'append_intent': {
      requireState(current, 'streaming');
      if (current.progressiveEligibility.status !== 'frozen' ||
          !current.progressiveEligibility.allowed) {
        throw stateError('invalid_transition', 'Progressive append is not authorized.');
      }
      if (!current.stream.flue || current.stream.pendingAppend) {
        throw stateError('invalid_transition', 'Another append is pending or Flue is unbound.');
      }
      validatePosition(mutation.position);
      const prior = current.stream.flue.lastAcceptedPosition;
      if (prior && comparePosition(mutation.position, prior) <= 0) {
        throw stateError('cursor_gap', 'Flue position is duplicate or out of order.');
      }
      if (mutation.from !== current.stream.acknowledgedByteLength ||
          !Number.isSafeInteger(mutation.to) || mutation.to <= mutation.from ||
          mutation.to - mutation.from > MAX_SLACK_PENDING_APPEND_BYTES) {
        throw stateError('cursor_gap', 'Append byte cursor is not contiguous or bounded.');
      }
      validateHash(mutation.hash, 'Pending append hash');
      const cursor = current.stream.slackAppendCursor + 1;
      next.stream.flue!.lastAcceptedPosition = { ...mutation.position };
      next.stream.pendingAppend = {
        cursor,
        from: mutation.from,
        to: mutation.to,
        hash: mutation.hash,
      };
      next.repairRequired = true;
      return next;
    }
    case 'append_acknowledged': {
      requireState(current, 'streaming');
      const pending = current.stream.pendingAppend;
      if (!pending || mutation.cursor !== pending.cursor ||
          mutation.cursor !== current.stream.slackAppendCursor + 1) {
        throw stateError('cursor_gap', 'Slack append acknowledgement is not contiguous.');
      }
      validateHash(mutation.acknowledgedPrefixHash, 'Acknowledged prefix hash');
      if (mutation.acknowledgedPrefixHash !== pending.hash) {
        throw stateError('cursor_gap', 'Slack append acknowledgement hash does not match intent.');
      }
      next.stream.acknowledgedByteLength = pending.to;
      next.stream.slackAppendCursor = pending.cursor;
      next.stream.acknowledgedPrefixHash = mutation.acknowledgedPrefixHash;
      delete next.stream.pendingAppend;
      next.repairRequired = false;
      // This transition happens only after Slack accepted the answer bytes, so
      // it is visibility evidence rather than merely a stream-start attempt.
      // It also covers prose appended to an already-open native task stream.
      if (current.schemaVersion !== 1 && current.progressiveIntent.status === 'requested' &&
          current.telemetry?.firstProgressiveEffectAt === undefined) {
        next.telemetry = { ...current.telemetry, firstProgressiveEffectAt: at };
      }
      return next;
    }
    case 'append_rejected': {
      requireState(current, 'streaming');
      const pending = current.stream.pendingAppend;
      if (!pending || mutation.cursor !== pending.cursor) {
        throw stateError('cursor_gap', 'Slack append rejection does not match its intent.');
      }
      delete next.stream.pendingAppend;
      next.repairRequired = false;
      return next;
    }
    case 'close_stream':
      requireState(current, 'streaming');
      if (current.stream.pendingAppend) {
        throw stateError('invalid_transition', 'A pending append must be reconciled before close.');
      }
      next.stream.state = 'reconciling';
      if (mutation.outcome) next.stream.presentationOutcome = mutation.outcome;
      if (mutation.degradationReason) next.stream.degradationReason = mutation.degradationReason;
      if (mutation.terminalSuffixBytes !== undefined) {
        if (!Number.isSafeInteger(mutation.terminalSuffixBytes) || mutation.terminalSuffixBytes < 0) {
          throw stateError('invalid_input', 'Terminal suffix length is invalid.');
        }
        next.stream.terminalSuffixBytes = mutation.terminalSuffixBytes;
      }
      return next;
    case 'mark_finalizing':
      requireState(current, 'reconciling');
      next.stream.state = 'finalizing';
      next.repairRequired = true;
      return next;
    case 'mark_fallback':
      requireState(current, 'starting');
      next.stream.state = 'fallback';
      next.stream.presentationOutcome = mutation.outcome;
      // A confirmed stream rejection still requires the fallback artifact.
      // Keep it visible to repair until that post has an exact receipt.
      next.repairRequired = true;
      return next;
    case 'mark_file_share_intent':
      // Files publish through one completion call that Slack cannot stream,
      // so the terminal takes the fallback route from the start. Repair stays
      // visible until the completion has a receipt.
      requireState(current, 'absent');
      next.stream.state = 'fallback';
      next.stream.presentationOutcome = 'terminal_only';
      next.repairRequired = true;
      return next;
    case 'retire_stream_for_file_share': {
      // Reserve cleanup before any Slack call. A resumed cleanup keeps the
      // same coordinate and takes a fresh fence; no terminal may race it.
      if (current.schemaVersion === 3 && current.terminalDelivery.state !== 'none') {
        throw stateError('terminal_rewrite', 'A terminal stream cannot be retired for a file share.');
      }
      if (current.stream.state === 'fallback' && current.stream.priorStreamMessageTs) {
        return next;
      }
      requireState(current, 'streaming');
      if (!current.stream.messageTs || current.stream.pendingAppend) {
        throw stateError('invalid_transition', 'File sharing requires a known, settled interim stream.');
      }
      next.stream = {
        state: 'fallback',
        priorStreamMessageTs: current.stream.messageTs,
        acknowledgedByteLength: 0,
        slackAppendCursor: 0,
        presentationOutcome: 'terminal_only',
      };
      next.repairRequired = true;
      return next;
    }
    case 'file_share_stream_retired':
      requireState(current, 'fallback');
      if (current.stream.priorStreamMessageTs !== mutation.messageTs) {
        throw stateError('coordinate_conflict', 'File share cleanup does not match the saved stream.');
      }
      validateSlackTimestamp(mutation.messageTs, 'Retired Slack stream coordinate');
      delete next.stream.priorStreamMessageTs;
      return next;
    case 'mark_artifact_delivered':
      if (current.stream.state !== 'finalizing' && current.stream.state !== 'fallback') {
        throw stateError('invalid_transition', 'Only a finalizing or fallback artifact can deliver.');
      }
      if (current.stream.priorStreamMessageTs) {
        throw stateError('invalid_transition', 'Interim stream cleanup must finish before file delivery.');
      }
      if (mutation.messageTs !== undefined) {
        if (current.stream.state !== 'fallback' || current.stream.messageTs) {
          throw stateError('coordinate_conflict', 'Fallback coordinate is not assignable.');
        }
        validateSlackTimestamp(mutation.messageTs, 'Slack fallback coordinate');
        next.stream.messageTs = mutation.messageTs;
      }
      next.stream.state = 'artifact_delivered';
      next.stream.presentationOutcome = mutation.outcome;
      next.repairRequired = false;
      return next;
    case 'mark_finalized':
      requireState(current, 'artifact_delivered');
      next.stream.state = 'finalized';
      next.repairRequired = false;
      return next;
    case 'mark_non_stream_finalized':
      requireState(current, 'absent');
      next.stream.state = 'finalized';
      next.stream.presentationOutcome = 'terminal_only';
      next.repairRequired = false;
      return next;
    case 'mark_unknown':
      if (current.stream.state === 'finalized') {
        throw stateError('terminal_rewrite', 'A finalized presentation is immutable.');
      }
      next.stream.state = 'unknown';
      next.stream.presentationOutcome = 'unknown';
      next.stream.degradationReason = mutation.degradationReason;
      next.repairRequired = true;
      return next;
    case 'reconcile_unknown_stream':
      // An uncertain Slack effect on a stream whose message coordinate is
      // already known is recoverable exactly like a finalizing stream: stop
      // without chunks, then replace the message contents. Without a
      // coordinate there is nothing to reconcile against, so the state stays
      // unknown for abandonment.
      requireState(current, 'unknown');
      if (!current.stream.messageTs) {
        throw stateError('invalid_transition', 'Only a stream with a known Slack coordinate can reconcile.');
      }
      next.stream.state = 'finalizing';
      delete next.stream.pendingAppend;
      next.stream.presentationOutcome =
        current.stream.acknowledgedByteLength > 0 ? 'progressive' : 'terminal_only';
      next.repairRequired = true;
      return next;
    case 'stream_message_lost':
      // Slack answered `message_not_found` for the exact saved coordinate
      // (for example after a long-idle stream expired). Nothing at that
      // coordinate can carry the terminal, and nothing there shows it, so the
      // approved terminal posts once as a fresh message through the fallback
      // route instead of the run ending with no visible answer. A definite
      // content rejection of the replacement (`msg_too_long`) takes the same
      // route: that coordinate can never carry this terminal either.
      requireState(current, 'finalizing');
      if (!current.stream.messageTs || current.stream.messageTs !== mutation.messageTs) {
        throw stateError('coordinate_conflict', 'Lost stream does not match the saved coordinate.');
      }
      return abandonStreamForFreshFinal(next);
    case 'retire_aged_stream':
      // Slack seals a native stream a few minutes after it starts. A long
      // turn closes its stream first, while the coordinate still answers,
      // and its terminal posts once as a fresh message. Nothing is projected
      // onto the closed stream afterwards.
      requireState(current, 'streaming');
      if (current.stream.pendingAppend) {
        throw stateError('invalid_transition', 'A pending append must be reconciled before retirement.');
      }
      if (current.stream.messageTs !== mutation.messageTs) {
        throw stateError('coordinate_conflict', 'Retired stream does not match the saved coordinate.');
      }
      if (current.schemaVersion === 3 && current.terminalDelivery.state !== 'none') {
        throw stateError('terminal_rewrite', 'A stream carrying a terminal cannot be retired.');
      }
      return abandonStreamForFreshFinal(next);
    case 'stream_coordinate_lost':
      // A checklist card or streamed prefix was started, but its coordinate
      // never reached the row (an ambiguous start, or a lost write race).
      // Nothing can be reconciled without it. No terminal was ever intended,
      // so that start cannot have shown the answer: the terminal posts once,
      // fresh, rather than the run waiting forever with no reply.
      requireV3(current);
      requireV3(next);
      if ((current.stream.state !== 'starting' && current.stream.state !== 'unknown') ||
          current.stream.messageTs || current.terminalDelivery.state !== 'none') {
        throw stateError('invalid_transition', 'Only an unrecorded non-terminal stream can be abandoned.');
      }
      return abandonStreamForFreshFinal(next);
    case 'adopt_plan': {
      // A substantive @-mention is classified AFTER Work admission froze this
      // presentation, so — unlike ambient/obvious-work turns — its work
      // checklist never reached buildPlan at create time. Attach the plan now,
      // but only before any Slack effect, only when native tasks are on, and
      // only when no plan is already frozen: ambient/obvious-work turns carry
      // their plan from admission and must never be re-attached or reordered.
      if (current.plan) {
        throw stateError('terminal_rewrite', 'A native plan is already frozen.');
      }
      if (!presentationUsesNativeTasks(current)) {
        throw stateError('invalid_transition', 'Native tasks are disabled for this presentation.');
      }
      if (current.schemaVersion === 3 && mutation.taskLabels.length < 2) {
        throw stateError('invalid_input', 'V3 task plans require multiple committed milestones.');
      }
      requireState(current, 'absent');
      // Late labels (a Clef-decided work turn) can arrive after a final that
      // posts fresh, with no stream; a plan must not attach to a finished reply.
      if (current.schemaVersion === 3 && current.terminalDelivery.state !== 'none') {
        throw stateError('invalid_transition', 'A plan cannot attach once the terminal delivery began.');
      }
      next.plan = current.schemaVersion === 3
        ? buildPlanV3(current.runId, mutation.taskLabels)
        : buildPlan(current.runId, mutation.taskLabels);
      return next;
    }
    case 'set_task_status': {
      if (current.schemaVersion === 3) {
        throw stateError(
          'invalid_transition',
          'V3 tasks must transition independently by stable task id.',
        );
      }
      if (!current.plan) {
        throw stateError('invalid_transition', 'Ordinary replies have no native tasks.');
      }
      const statuses = new Set(current.plan.tasks.map((task) => task.status));
      if (statuses.size !== 1) {
        throw stateError('invalid_transition', 'Native task state is not Run-coherent.');
      }
      const existing = current.plan.tasks[0]!.status;
      if (existing === 'complete' || existing === 'error') {
        throw stateError('terminal_rewrite', 'Terminal native tasks are immutable.');
      }
      if (mutation.status === 'in_progress' && existing !== 'pending') {
        throw stateError('invalid_transition', 'Native tasks can begin only once.');
      }
      next.plan!.tasks = current.plan.tasks.map((task) => ({
        ...task,
        status: mutation.status,
      }));
      return next;
    }
    case 'transition_task': {
      requireV3(current);
      requireV3(next);
      if (!current.plan || !next.plan) {
        throw stateError('invalid_transition', 'Ordinary replies have no committed tasks.');
      }
      validateId(mutation.taskId, 'Task id');
      const index = current.plan.tasks.findIndex((task) => task.id === mutation.taskId);
      if (index < 0) throw stateError('invalid_input', 'Task id is not part of this Run.');
      const existing = current.plan.tasks[index]!;
      if (existing.status === 'complete' || existing.status === 'error') {
        throw stateError('terminal_rewrite', 'Terminal task outcomes are immutable.');
      }
      if (mutation.to === 'in_progress') {
        if (existing.status !== 'pending') {
          throw stateError('invalid_transition', 'A task can begin only once.');
        }
        if (mutation.detail !== undefined) {
          throw stateError('invalid_input', 'Only terminal task outcomes carry details.');
        }
        if (current.plan.tasks.some((task) => task.status === 'in_progress')) {
          throw stateError('invalid_transition', 'Only one milestone can be active at a time.');
        }
        if (current.plan.tasks.slice(0, index).some((task) =>
          task.status !== 'complete' && task.status !== 'error'
        )) {
          throw stateError('invalid_transition', 'Earlier milestones must settle first.');
        }
        next.plan.tasks[index] = { ...existing, status: 'in_progress' };
        return next;
      }
      if (!isTaskOutcome(mutation.to)) {
        throw stateError('invalid_input', 'Task outcome is invalid.');
      }
      if (mutation.detail === undefined) {
        throw stateError('invalid_input', 'Terminal task outcomes require a readable detail.');
      }
      validateDetail(mutation.detail);
      if (!mutation.detail.startsWith(taskOutcomePrefix(mutation.to))) {
        throw stateError('invalid_input', 'Task detail must name its semantic outcome.');
      }
      const mayFinishWithoutStarting = mutation.to === 'skipped' || mutation.to === 'not_run';
      if (existing.status === 'pending' && !mayFinishWithoutStarting) {
        throw stateError(
          'invalid_transition',
          'Only skipped or not-run tasks may finish before starting.',
        );
      }
      if (existing.status === 'in_progress' && mutation.to === 'not_run') {
        throw stateError('invalid_transition', 'A started task cannot become not run.');
      }
      next.plan.tasks[index] = {
        id: existing.id,
        title: existing.title,
        status: taskProjectionStatus(mutation.to),
        outcome: mutation.to,
        detail: mutation.detail,
      };
      return next;
    }
    case 'set_lifecycle_phase': {
      requireV3(current);
      requireV3(next);
      if (!isLifecyclePhase(mutation.phase)) {
        throw stateError('invalid_input', 'Lifecycle phase is invalid.');
      }
      assertLifecycleTransition(current.lifecyclePhase, mutation.phase);
      next.lifecyclePhase = mutation.phase;
      next.repairRequired = v3RepairRequired(next);
      return next;
    }
    case 'record_repair_attempt': {
      requireV3(current);
      requireV3(next);
      if (!current.repairRequired || !presentationHasTerminalOutcome(current)) {
        throw stateError('invalid_transition', 'Only a settled terminal outcome may be paced.');
      }
      validatePositiveInteger(mutation.nextRetryAt, 'Presentation repair retry time');
      next.repair = {
        attempts: (current.repair?.attempts ?? 0) + 1,
        nextRetryAt: mutation.nextRetryAt,
      };
      return next;
    }
    case 'set_current_activity': {
      requireV3(current);
      requireV3(next);
      validateActivity(mutation.activity, current.sessionGeneration);
      if (mutation.activity.operation.certainty !== 'pending') {
        throw stateError('invalid_input', 'A new activity operation must begin pending.');
      }
      if (current.currentActivity &&
          mutation.activity.sequence <= current.currentActivity.sequence) {
        throw stateError('invalid_transition', 'Activity sequence must advance monotonically.');
      }
      if (current.currentActivity &&
          (current.currentActivity.operation.certainty === 'pending' ||
            current.currentActivity.operation.certainty === 'unknown')) {
        throw stateError('invalid_transition', 'Current activity effect requires reconciliation.');
      }
      if (current.currentActivity &&
          mutation.activity.operation.operationId ===
            current.currentActivity.operation.operationId) {
        throw stateError('identity_conflict', 'A new activity requires a new operation id.');
      }
      next.currentActivity = structuredClone(mutation.activity);
      if (next.lifecyclePhase === 'admitted') next.lifecyclePhase = 'active';
      next.repairRequired = v3RepairRequired(next);
      return next;
    }
    case 'select_activity_projection': {
      requireV3(current);
      requireV3(next);
      if (!current.currentActivity || current.currentActivity.operation.certainty !== 'pending') {
        throw stateError('invalid_transition', 'Activity projection requires a pending activity.');
      }
      if (current.activityProjection.surface !== 'unselected') {
        throw stateError('terminal_rewrite', 'Activity projection surface is already frozen.');
      }
      if (mutation.surface !== 'message' && mutation.surface !== 'assistant_status') {
        throw stateError('invalid_input', 'Activity projection surface is invalid.');
      }
      next.activityProjection = { surface: mutation.surface, state: 'selected' };
      next.repairRequired = v3RepairRequired(next);
      return next;
    }
    case 'retry_activity': {
      requireV3(current);
      requireV3(next);
      if (!current.currentActivity ||
          current.currentActivity.operation.certainty !== 'failed') {
        throw stateError('invalid_transition', 'Only a confirmed failed activity may retry.');
      }
      validateId(mutation.operationId, 'Activity operation id');
      if (mutation.operationId === current.currentActivity.operation.operationId) {
        throw stateError('identity_conflict', 'Activity retry requires a new operation id.');
      }
      next.currentActivity!.operation = {
        operationId: mutation.operationId,
        certainty: 'pending',
      };
      next.repairRequired = v3RepairRequired(next);
      return next;
    }
    case 'record_activity_receipt': {
      requireV3(current);
      requireV3(next);
      if (!current.currentActivity || !next.currentActivity) {
        throw stateError('invalid_transition', 'There is no current activity operation.');
      }
      if (current.activityProjection.surface === 'unselected') {
        throw stateError('invalid_transition', 'Activity projection surface is missing.');
      }
      if (mutation.certainty === 'acknowledged') {
        if (current.activityProjection.surface === 'message') {
          if (mutation.messageTs === undefined) {
            throw stateError('invalid_input', 'Message activity acknowledgement requires a coordinate.');
          }
          validateSlackTimestamp(mutation.messageTs, 'Activity message timestamp');
          if (current.activityProjection.messageTs &&
              current.activityProjection.messageTs !== mutation.messageTs) {
            throw stateError('coordinate_conflict', 'Activity coordinate is immutable.');
          }
          next.activityProjection = {
            surface: 'message',
            state: 'visible',
            messageTs: mutation.messageTs,
          };
        } else {
          if (mutation.messageTs !== undefined) {
            throw stateError('invalid_input', 'Assistant status has no message coordinate.');
          }
          const cleanupAlreadyAcknowledged = current.cleanup.state === 'required' &&
            current.cleanup.operation.certainty === 'acknowledged';
          if (!cleanupAlreadyAcknowledged) {
            next.activityProjection = { surface: 'assistant_status', state: 'visible' };
          }
        }
      } else if (mutation.messageTs !== undefined) {
        throw stateError('invalid_input', 'Only acknowledged activity carries a coordinate.');
      }
      next.currentActivity.operation = transitionReceipt(
        current.currentActivity.operation,
        mutation.operationId,
        mutation.certainty,
      );
      next.repairRequired = v3RepairRequired(next);
      return next;
    }
    case 'mark_activity_unavailable': {
      requireV3(current);
      requireV3(next);
      if (current.activityProjection.surface !== 'assistant_status' ||
          current.activityProjection.state === 'cleared' ||
          !current.currentActivity ||
          (current.currentActivity.operation.certainty !== 'failed' &&
            current.currentActivity.operation.certainty !== 'unknown')) {
        throw stateError(
          'invalid_transition',
          'Only a rejected or ambiguous native activity may become unavailable.',
        );
      }
      next.activityProjection = { surface: 'assistant_status', state: 'unavailable' };
      next.repairRequired = v3RepairRequired(next);
      return next;
    }
    case 'set_agent_session_desired': {
      requireV3(current);
      requireV3(next);
      if (current.agentSession.disposition) {
        throw stateError('terminal_rewrite', 'Agent Session repair is already terminal.');
      }
      if (!isAgentSessionState(mutation.desired)) {
        throw stateError('invalid_input', 'Agent Session state is invalid.');
      }
      validateId(mutation.operationId, 'Agent Session operation id');
      const supersedesProcessing = current.agentSession.desired === 'processing' &&
        mutation.desired !== 'processing';
      if (current.agentSession.operation &&
          current.agentSession.operation.certainty !== 'acknowledged' &&
          current.agentSession.operation.certainty !== 'failed' &&
          !supersedesProcessing) {
        throw stateError('invalid_transition', 'Agent Session operation is unresolved.');
      }
      if (current.agentSession.desired !== 'processing') {
        throw stateError('terminal_rewrite', 'Agent Session desired state is terminal.');
      }
      next.agentSession = {
        ...current.agentSession,
        desired: mutation.desired,
        operation: { operationId: mutation.operationId, certainty: 'pending' },
      };
      next.repairRequired = v3RepairRequired(next);
      return next;
    }
    case 'record_agent_session_receipt': {
      requireV3(current);
      requireV3(next);
      if (!current.agentSession.operation) {
        throw stateError('invalid_transition', 'There is no Agent Session operation.');
      }
      if (mutation.certainty === 'acknowledged') {
        if (mutation.acknowledged !== current.agentSession.desired) {
          throw stateError('identity_conflict', 'Acknowledged Agent Session state is mismatched.');
        }
        next.agentSession.acknowledged = mutation.acknowledged;
      } else if (mutation.acknowledged !== undefined) {
        throw stateError('invalid_input', 'Only acknowledged receipts carry session state.');
      }
      next.agentSession.operation = transitionReceipt(
        current.agentSession.operation,
        mutation.operationId,
        mutation.certainty,
      );
      next.repairRequired = v3RepairRequired(next);
      return next;
    }
    case 'retry_agent_session': {
      requireV3(current);
      requireV3(next);
      if (current.agentSession.disposition || !current.agentSession.operation ||
          current.agentSession.operation.certainty !== 'failed') {
        throw stateError('invalid_transition', 'Only a confirmed failed Agent Session effect may retry.');
      }
      validateId(mutation.operationId, 'Agent Session operation id');
      if (mutation.operationId === current.agentSession.operation.operationId) {
        throw stateError('identity_conflict', 'Agent Session retry requires a new operation id.');
      }
      next.agentSession.operation = { operationId: mutation.operationId, certainty: 'pending' };
      next.repairRequired = v3RepairRequired(next);
      return next;
    }
    case 'mark_agent_session_unavailable': {
      requireV3(current);
      requireV3(next);
      if (current.agentSession.disposition || !current.agentSession.operation ||
          current.agentSession.operation.certainty !== 'failed') {
        throw stateError(
          'invalid_transition',
          'Only a confirmed failed Agent Session effect may become unavailable.',
        );
      }
      next.agentSession.disposition = 'unavailable';
      next.repairRequired = v3RepairRequired(next);
      return next;
    }
    case 'supersede_shared_repair_effects': {
      requireV3(current);
      requireV3(next);
      let superseded = false;
      if (!current.agentSession.disposition &&
          (!current.agentSession.operation ||
            current.agentSession.operation.certainty === 'failed')) {
        next.agentSession.disposition = 'superseded';
        superseded = true;
      }
      if (current.activityProjection.surface === 'assistant_status' &&
          (current.activityProjection.state === 'visible' ||
            current.activityProjection.state === 'unavailable' &&
            current.currentActivity?.operation.certainty === 'unknown') &&
          (current.cleanup.state === 'not_required' ||
            current.cleanup.operation.certainty === 'failed')) {
        next.cleanup = { state: 'not_required', disposition: 'superseded' };
        superseded = true;
      }
      if (!superseded) {
        throw stateError(
          'invalid_transition',
          'No absent or confirmed failed shared repair effect may be superseded.',
        );
      }
      next.repairRequired = v3RepairRequired(next);
      return next;
    }
    case 'record_terminal_delivery_intent': {
      requireV3(current);
      requireV3(next);
      if (current.terminalDelivery.state !== 'none') {
        throw stateError('terminal_rewrite', 'Terminal delivery intent is already frozen.');
      }
      if (current.stream.priorStreamMessageTs) {
        throw stateError('invalid_transition', 'Interim stream cleanup must finish before terminal delivery.');
      }
      validateId(mutation.operationId, 'Terminal delivery operation id');
      if (mutation.reason !== undefined &&
          (mutation.reason !== 'stopped' || mutation.result !== 'answer')) {
        throw stateError('invalid_input', 'Terminal delivery reason is invalid.');
      }
      next.terminalDelivery = {
        state: 'intended',
        result: mutation.result,
        operation: { operationId: mutation.operationId, certainty: 'pending' },
        ...(mutation.reason ? { reason: mutation.reason } : {}),
      };
      next.lifecyclePhase = 'terminal_intended';
      next.repairRequired = v3RepairRequired(next);
      return next;
    }
    case 'record_terminal_delivery_receipt': {
      requireV3(current);
      requireV3(next);
      if (current.terminalDelivery.state !== 'intended' ||
          next.terminalDelivery.state !== 'intended') {
        throw stateError('invalid_transition', 'Terminal delivery intent is missing.');
      }
      next.terminalDelivery.operation = transitionReceipt(
        current.terminalDelivery.operation,
        mutation.operationId,
        mutation.certainty,
      );
      if (mutation.certainty === 'unknown') next.lifecyclePhase = 'recovery_required';
      next.repairRequired = v3RepairRequired(next);
      return next;
    }
    case 'abandon_terminal_delivery': {
      requireV3(current);
      requireV3(next);
      if (current.terminalDelivery.state !== 'intended' ||
          current.terminalDelivery.operation.operationId !== mutation.operationId ||
          current.terminalDelivery.operation.certainty === 'acknowledged') {
        throw stateError(
          'invalid_transition',
          'Only an unacknowledged terminal delivery may be abandoned.',
        );
      }
      next.terminalDelivery = {
        state: 'abandoned',
        result: 'failure',
        operation: {
          operationId: current.terminalDelivery.operation.operationId,
          certainty: 'failed',
        },
      };
      next.repairRequired = v3RepairRequired(next);
      return next;
    }
    case 'record_continuation_plan': {
      requireV3(current);
      requireV3(next);
      // The plan decides whether the final carries the footer, so it is frozen
      // with the terminal intent and before that intent is acknowledged. Only
      // a recovery that must shrink the final may re-plan, and only while no
      // follow-up has started.
      if (current.continuations && (!mutation.replace ||
          current.continuations.state !== 'active' ||
          current.continuations.parts.some((part) => part.operation))) {
        throw stateError('terminal_rewrite', 'The continuation plan is already frozen.');
      }
      if (current.terminalDelivery.state !== 'intended' ||
          current.terminalDelivery.operation.certainty === 'acknowledged') {
        throw stateError('invalid_transition', 'Continuations are planned with an unsent final.');
      }
      if (mutation.replace && mutation.parts.length === 0) {
        delete next.continuations;
        next.repairRequired = v3RepairRequired(next);
        return next;
      }
      // Three follow-ups; a recovery split with a smaller first message may
      // allow one more.
      const allowed = slackContinuationPartAllowance(mutation.split);
      if (mutation.parts.length < 1 || mutation.parts.length > allowed) {
        throw stateError(
          'invalid_input',
          'A reply has one to three continuation messages, or up to four on a recovery split.',
        );
      }
      for (const text of mutation.parts) validateContinuationText(text);
      validateReplySplit(mutation.split);
      validateReplyClosing(mutation.closing);
      if (mutation.shaped !== undefined && mutation.shaped !== true) {
        throw stateError('invalid_input', 'Continuation shape marker must be true.');
      }
      if (mutation.headerOverhead !== undefined &&
          (mutation.headerOverhead !== true || mutation.shaped !== true)) {
        throw stateError('invalid_input', 'Continuation header overhead marker must be true on a shaped plan.');
      }
      next.continuations = {
        state: 'active',
        ...(mutation.shaped ? { shaped: true as const } : {}),
        ...(mutation.headerOverhead ? { headerOverhead: true as const } : {}),
        ...(mutation.split ? { split: structuredClone(mutation.split) } : {}),
        parts: mutation.parts.map((text) => ({ text })),
        closing: structuredClone(mutation.closing),
      };
      next.repairRequired = v3RepairRequired(next);
      return next;
    }
    case 'record_continuation_intent': {
      requireV3(current);
      requireV3(next);
      const plan = current.continuations;
      if (!plan || plan.state !== 'active' || !next.continuations) {
        throw stateError('invalid_transition', 'No continuation is owed.');
      }
      if (current.terminalDelivery.state !== 'intended' ||
          current.terminalDelivery.operation.certainty !== 'acknowledged') {
        throw stateError('invalid_transition', 'Continuations follow an acknowledged final.');
      }
      const owed = plan.parts.findIndex((part) => part.operation?.certainty !== 'acknowledged');
      const part = plan.parts[mutation.index];
      if (mutation.index !== owed || !part ||
          (part.operation && part.operation.certainty !== 'failed')) {
        throw stateError('invalid_transition', 'Only the next unsent continuation may start.');
      }
      validateId(mutation.operationId, 'Continuation operation id');
      // A retry keeps its operation id, so Slack can return the original post.
      next.continuations.parts[mutation.index]!.operation = {
        operationId: mutation.operationId,
        certainty: 'pending',
      };
      next.repairRequired = v3RepairRequired(next);
      return next;
    }
    case 'record_continuation_receipt': {
      requireV3(current);
      requireV3(next);
      const part = current.continuations?.parts[mutation.index];
      const nextPart = next.continuations?.parts[mutation.index];
      if (current.continuations?.state !== 'active' || !part?.operation || !nextPart) {
        throw stateError('invalid_transition', 'Continuation intent is missing.');
      }
      nextPart.operation = transitionReceipt(
        part.operation,
        mutation.operationId,
        mutation.certainty,
      );
      if (mutation.certainty === 'acknowledged') {
        const messageTs = mutation.messageTs ?? '';
        validateSlackTimestamp(messageTs, 'Slack continuation coordinate');
        nextPart.messageTs = messageTs;
        if (next.continuations!.parts.every((entry) =>
          entry.operation?.certainty === 'acknowledged'
        )) next.continuations!.state = 'delivered';
      } else if (mutation.messageTs !== undefined) {
        throw stateError('invalid_input', 'Only an acknowledged continuation has a coordinate.');
      }
      next.repairRequired = v3RepairRequired(next);
      return next;
    }
    case 'resplit_continuations': {
      requireV3(current);
      requireV3(next);
      const plan = current.continuations;
      if (!plan || plan.state !== 'active' || !next.continuations) {
        throw stateError('invalid_transition', 'No continuation is owed.');
      }
      const owed = plan.parts.findIndex((part) => part.operation?.certainty !== 'acknowledged');
      // Only a part Slack definitely refused may change: nothing of it is visible.
      if (mutation.index !== owed || plan.parts[mutation.index]?.operation?.certainty !== 'failed') {
        throw stateError('invalid_transition', 'Only a refused unsent continuation may be re-split.');
      }
      const resplits = (plan.resplits ?? 0) + 1;
      if (resplits > MAX_SLACK_CONTINUATION_RESPLITS) {
        throw stateError('invalid_transition', 'The continuation re-split bound is exhausted.');
      }
      // A re-split may use every follow-up the plan can store before it
      // shortens the reply.
      if (mutation.parts.length < 1 ||
          mutation.index + mutation.parts.length > MAX_SLACK_CONTINUATION_PARTS) {
        throw stateError('invalid_input', 'A re-split keeps the reply within its message count.');
      }
      for (const text of mutation.parts) validateContinuationText(text);
      next.continuations.parts = [
        ...next.continuations.parts.slice(0, mutation.index),
        ...mutation.parts.map((text) => ({ text })),
      ];
      next.continuations.resplits = resplits;
      next.repairRequired = v3RepairRequired(next);
      return next;
    }
    case 'abandon_continuations': {
      requireV3(current);
      requireV3(next);
      if (current.continuations?.state !== 'active' || !next.continuations) {
        throw stateError('invalid_transition', 'Only owed continuations may be abandoned.');
      }
      next.continuations.state = 'abandoned';
      next.repairRequired = v3RepairRequired(next);
      return next;
    }
    case 'supersede_failed_answer_delivery': {
      requireV3(current);
      requireV3(next);
      if (current.terminalDelivery.state !== 'intended' ||
          current.terminalDelivery.result !== 'answer' ||
          current.terminalDelivery.operation.certainty !== 'failed') {
        throw stateError(
          'invalid_transition',
          'Only a confirmed failed answer delivery may be superseded by failure.',
        );
      }
      validateId(mutation.operationId, 'Terminal delivery operation id');
      if (mutation.operationId === current.terminalDelivery.operation.operationId) {
        throw stateError('identity_conflict', 'Terminal delivery supersession requires a new operation id.');
      }
      next.terminalDelivery = {
        state: 'intended',
        result: 'failure',
        operation: { operationId: mutation.operationId, certainty: 'pending' },
      };
      // The failure notice replaces the answer, so its follow-ups are not owed.
      if (next.continuations?.state === 'active') next.continuations.state = 'abandoned';
      next.lifecyclePhase = 'terminal_intended';
      next.repairRequired = v3RepairRequired(next);
      return next;
    }
    case 'supersede_failed_failure_delivery': {
      // The reverse of the case above. A failure notice whose write
      // conclusively failed never reached Slack, so a later attempt that has a
      // deliverable answer may replace it; the person then gets the answer
      // instead of a recovery notice. Pending, unknown or acknowledged
      // failures stay frozen: Slack may already show them.
      requireV3(current);
      requireV3(next);
      if (current.terminalDelivery.state !== 'intended' ||
          current.terminalDelivery.result !== 'failure' ||
          current.terminalDelivery.operation.certainty !== 'failed') {
        throw stateError(
          'invalid_transition',
          'Only a confirmed failed failure delivery may be superseded by an answer.',
        );
      }
      if (current.continuations?.parts.some((part) => part.operation)) {
        throw stateError('terminal_rewrite', 'A started continuation cannot be replanned.');
      }
      validateId(mutation.operationId, 'Terminal delivery operation id');
      if (mutation.operationId === current.terminalDelivery.operation.operationId) {
        throw stateError('identity_conflict', 'Terminal delivery supersession requires a new operation id.');
      }
      next.terminalDelivery = {
        state: 'intended',
        result: 'answer',
        operation: { operationId: mutation.operationId, certainty: 'pending' },
      };
      // A plan abandoned when an earlier failure replaced an answer never
      // started; the answer plans its own follow-ups again.
      delete next.continuations;
      next.lifecyclePhase = 'terminal_intended';
      next.repairRequired = v3RepairRequired(next);
      return next;
    }
    case 'retry_terminal_delivery': {
      requireV3(current);
      requireV3(next);
      if (current.terminalDelivery.state !== 'intended' ||
          next.terminalDelivery.state !== 'intended' ||
          current.terminalDelivery.operation.certainty !== 'failed') {
        throw stateError('invalid_transition', 'Only a confirmed failed terminal effect may retry.');
      }
      validateId(mutation.operationId, 'Terminal delivery operation id');
      if (mutation.operationId === current.terminalDelivery.operation.operationId) {
        throw stateError('identity_conflict', 'Terminal delivery retry requires a new operation id.');
      }
      next.terminalDelivery.operation = {
        operationId: mutation.operationId,
        certainty: 'pending',
      };
      next.lifecyclePhase = 'terminal_intended';
      next.repairRequired = v3RepairRequired(next);
      return next;
    }
    case 'record_cleanup_intent': {
      requireV3(current);
      requireV3(next);
      if (current.cleanup.state !== 'not_required') {
        throw stateError('terminal_rewrite', 'Cleanup intent is already frozen.');
      }
      if (current.cleanup.disposition) {
        throw stateError('terminal_rewrite', 'Shared cleanup repair is already terminal.');
      }
      if (!presentationHasTerminalOutcome(current)) {
        throw stateError('invalid_transition', 'Terminal outcome must be settled before cleanup.');
      }
      validateId(mutation.operationId, 'Cleanup operation id');
      const ambiguousNativeActivity = current.activityProjection.surface ===
          'assistant_status' && current.activityProjection.state === 'unavailable' &&
        current.currentActivity?.operation.certainty === 'unknown';
      if (mutation.target === 'activity' &&
          (current.activityProjection.surface === 'unselected' ||
            current.activityProjection.state !== 'visible' && !ambiguousNativeActivity)) {
        throw stateError('invalid_transition', 'There is no visible activity to clean up.');
      }
      next.cleanup = {
        state: 'required',
        target: mutation.target,
        operation: { operationId: mutation.operationId, certainty: 'pending' },
      };
      next.repairRequired = v3RepairRequired(next);
      return next;
    }
    case 'record_cleanup_receipt': {
      requireV3(current);
      requireV3(next);
      if (current.cleanup.state !== 'required' || next.cleanup.state !== 'required') {
        throw stateError('invalid_transition', 'Cleanup intent is missing.');
      }
      next.cleanup.operation = transitionReceipt(
        current.cleanup.operation,
        mutation.operationId,
        mutation.certainty,
      );
      if (mutation.certainty === 'acknowledged' && current.cleanup.target === 'activity') {
        if (current.activityProjection.surface === 'message') {
          next.activityProjection = { ...current.activityProjection, state: 'cleared' };
        } else if (current.activityProjection.surface === 'assistant_status') {
          next.activityProjection = { surface: 'assistant_status', state: 'cleared' };
        }
      }
      next.repairRequired = v3RepairRequired(next);
      return next;
    }
    case 'retry_cleanup': {
      requireV3(current);
      requireV3(next);
      if (current.cleanup.state !== 'required' || next.cleanup.state !== 'required' ||
          current.cleanup.operation.certainty !== 'failed') {
        throw stateError('invalid_transition', 'Only a confirmed failed cleanup may retry.');
      }
      validateId(mutation.operationId, 'Cleanup operation id');
      if (mutation.operationId === current.cleanup.operation.operationId) {
        throw stateError('identity_conflict', 'Cleanup retry requires a new operation id.');
      }
      next.cleanup.operation = { operationId: mutation.operationId, certainty: 'pending' };
      next.repairRequired = v3RepairRequired(next);
      return next;
    }
    case 'record_title_intent':
      if (current.title) {
        throw stateError('terminal_rewrite', 'Title ownership is already frozen.');
      }
      validateHash(mutation.valueHash, 'Title value hash');
      next.title = { valueHash: mutation.valueHash, outcome: 'pending' };
      return next;
    case 'record_title_outcome':
      if (!current.title || current.title.outcome !== 'pending') {
        throw stateError('terminal_rewrite', 'Title outcome is already terminal or missing.');
      }
      next.title = { ...current.title, outcome: mutation.outcome };
      return next;
    case 'reserve_midrun_reply': {
      requireV3(current);
      requireV3(next);
      validateSlackTimestamp(mutation.messageTs, 'Mid-run reply message');
      if (current.terminalDelivery.state !== 'none') {
        throw stateError('terminal_rewrite', 'The final reply is already under way.');
      }
      if (current.midRunReplies?.some((reply) => reply.messageTs === mutation.messageTs)) {
        throw stateError('identity_conflict', 'That message already has a mid-run reply.');
      }
      next.midRunReplies = [...current.midRunReplies ?? [], { messageTs: mutation.messageTs, at }];
      return next;
    }
    case 'record_midrun_reply_posted': {
      requireV3(current);
      requireV3(next);
      const replies = current.midRunReplies ?? [];
      if (!replies.some((reply) => reply.messageTs === mutation.messageTs)) {
        throw stateError('invalid_transition', 'Only a recorded mid-run reply can be marked posted.');
      }
      next.midRunReplies = replies.map((reply) =>
        reply.messageTs === mutation.messageTs ? { ...reply, posted: true } : reply);
      return next;
    }
  }
}

/** One bounded, content-free record emitted after canonical finalization. */
export function slackPresentationFinalizationRecord(
  presentation: SlackRunPresentation,
): SlackPresentationFinalizationRecord {
  if (presentation.stream.state !== 'finalized') {
    throw stateError('invalid_transition', 'Only a finalized presentation can emit evidence.');
  }
  const timing = presentationTiming(presentation);
  return {
    schemaVersion: 1,
    runRef: `run_${createHash('sha256').update(presentation.runId).digest('hex').slice(0, 24)}`,
    presentationSchemaVersion: presentation.schemaVersion,
    offer: presentationOffer(presentation),
    intent: presentationIntent(presentation),
    policyOutcome: presentationPolicyOutcome(presentation),
    deliveryOutcome: presentation.stream.presentationOutcome ?? 'pending',
    degradation: presentation.stream.degradationReason ?? 'none',
    acceptedBytes: presentation.stream.acknowledgedByteLength,
    terminalSuffixBytes: presentation.stream.terminalSuffixBytes ?? 0,
    timingMs: {
      ...(timing.offerToRequest === undefined
        ? {}
        : { offerToRequest: timing.offerToRequest }),
      ...(timing.requestToFirstEffect === undefined
        ? {}
        : { requestToFirstEffect: timing.requestToFirstEffect }),
      total: Math.max(0, presentation.updatedAt - presentation.createdAt),
    },
  };
}

function presentationOffer(presentation: SlackRunPresentation): string {
  const eligibility = presentation.progressiveEligibility;
  if (eligibility.status === 'pending') return 'pending';
  if (!eligibility.allowed) return `denied:${eligibility.reason}`;
  return eligibility.reason === 'final_answer_release' ? 'offered:final_answer_release' : 'offered';
}

function presentationIntent(presentation: SlackRunPresentation): string {
  if (presentation.schemaVersion === 1) return 'legacy';
  const intent = presentation.progressiveIntent;
  return intent.status === 'denied' ? `denied:${intent.reason}` : intent.status;
}

function presentationPolicyOutcome(presentation: SlackRunPresentation): string {
  const eligibility = presentation.progressiveEligibility;
  if (eligibility.status === 'pending') return 'pending';
  if (!eligibility.allowed) {
    return eligibility.reason === 'operations_disabled'
      ? 'operationally_disabled'
      : `runtime_denied:${eligibility.reason}`;
  }
  if (presentation.schemaVersion === 1) return 'legacy';
  const intent = presentation.progressiveIntent;
  if (intent.status === 'not_requested') return 'offered_not_requested';
  if (intent.status === 'denied') return `requested_denied:${intent.reason}`;
  if (intent.status !== 'requested') return `offered_${intent.status}`;
  const outcome = presentation.stream.presentationOutcome;
  // A retired release posts its final fresh, which records `fallback`, as a
  // stream Slack refused does; the `answer_release` log tells them apart.
  if (intent.toolCallId === HOST_RELEASE_INTENT_ID) return `host_released_${outcome ?? 'pending'}`;
  if (outcome === 'progressive') {
    return eligibility.reason === 'final_answer_release'
      ? 'requested_final_progressive'
      : 'requested_progressive';
  }
  if (outcome === 'corrected') return 'requested_corrected';
  if (outcome === 'fallback') return 'requested_fallback';
  return 'requested_terminal';
}

function presentationTiming(presentation: SlackRunPresentation): {
  offerToRequest?: number;
  requestToFirstEffect?: number;
} {
  if (presentation.schemaVersion === 1 ||
      presentation.progressiveIntent.status !== 'requested') return {};
  const offeredAt = presentation.telemetry?.eligibilityDecidedAt;
  const requestedAt = presentation.progressiveIntent.requestedAt;
  const firstEffectAt = presentation.telemetry?.firstProgressiveEffectAt;
  return {
    ...(offeredAt === undefined
      ? {}
      : { offerToRequest: Math.max(0, requestedAt - offeredAt) }),
    ...(firstEffectAt === undefined
      ? {}
      : { requestToFirstEffect: Math.max(0, firstEffectAt - requestedAt) }),
  };
}

function collectPresentationLatencies(
  presentation: SlackRunPresentation,
  offerToRequest: number[],
  requestToFirstEffect: number[],
  total: number[],
): void {
  const timing = presentationTiming(presentation);
  if (timing.offerToRequest !== undefined) offerToRequest.push(timing.offerToRequest);
  if (timing.requestToFirstEffect !== undefined) {
    requestToFirstEffect.push(timing.requestToFirstEffect);
  }
  if (presentation.stream.state === 'finalized') {
    total.push(Math.max(0, presentation.updatedAt - presentation.createdAt));
  }
}

function emptyLatencySummary(): SlackPresentationLatencySummary {
  return { count: 0, min: null, p50: null, p90: null, max: null };
}

function summarizeLatency(values: readonly number[]): SlackPresentationLatencySummary {
  if (values.length === 0) return emptyLatencySummary();
  const ordered = [...values].sort((left, right) => left - right);
  return {
    count: ordered.length,
    min: ordered[0]!,
    p50: percentile(ordered, 0.5),
    p90: percentile(ordered, 0.9),
    max: ordered.at(-1)!,
  };
}

function percentile(ordered: readonly number[], quantile: number): number {
  return ordered[Math.max(0, Math.ceil(ordered.length * quantile) - 1)]!;
}

function increment(target: Record<string, number>, key: string): void {
  target[key] = (target[key] ?? 0) + 1;
}

function isProgressiveIntent(value: unknown): value is SlackProgressiveIntent {
  if (!value || typeof value !== 'object') return false;
  const intent = value as Record<string, unknown>;
  if (intent.status === 'unresolved') return Object.keys(intent).length === 1;
  if (intent.status === 'pending') {
    return typeof intent.toolCallId === 'string' && intent.toolCallId.length > 0;
  }
  if (intent.status === 'requested') {
    return typeof intent.toolCallId === 'string' && intent.toolCallId.length > 0 &&
      typeof intent.requestedAt === 'number' && Number.isSafeInteger(intent.requestedAt) &&
      intent.requestedAt >= 0;
  }
  if (intent.status === 'not_requested') {
    return typeof intent.decidedAt === 'number' && Number.isSafeInteger(intent.decidedAt) &&
      intent.decidedAt >= 0;
  }
  if (intent.status === 'denied') {
    return isProgressiveIntentDenialReason(intent.reason) &&
      typeof intent.decidedAt === 'number' &&
      Number.isSafeInteger(intent.decidedAt) &&
      intent.decidedAt >= 0;
  }
  return false;
}

function requireProgressiveIntent(
  presentation: SlackRunPresentation,
): asserts presentation is SlackRunPresentationV2 | SlackRunPresentationV3 {
  if (presentation.schemaVersion === 1) {
    throw stateError('invalid_transition', 'Legacy presentations do not store model intent.');
  }
  if (presentation.progressiveEligibility.status !== 'frozen' ||
      !presentation.progressiveEligibility.allowed) {
    throw stateError('invalid_transition', 'Progressive intent was not offered by runtime policy.');
  }
  if (presentation.stream.state === 'finalized' || presentation.stream.state === 'fallback' ||
      presentation.stream.state === 'artifact_delivered' ||
      presentation.stream.state === 'finalizing' || presentation.stream.state === 'reconciling') {
    throw stateError('terminal_rewrite', 'A terminal presentation cannot change model intent.');
  }
}

function requireProgressiveIntentState<S extends SlackProgressiveIntent['status']>(
  presentation: SlackRunPresentationV2 | SlackRunPresentationV3,
  expected: S,
): asserts presentation is (SlackRunPresentationV2 | SlackRunPresentationV3) & {
  progressiveIntent: Extract<SlackProgressiveIntent, { status: S }>;
} {
  if (presentation.progressiveIntent.status !== expected) {
    throw stateError(
      'invalid_transition',
      `Progressive intent is not ${expected}.`,
    );
  }
}

function isAllowedProgressiveReason(reason: SlackProgressiveEligibilityReason): boolean {
  return reason === 'safe_early_release' || reason === 'final_answer_release';
}

/** The relay and prompt mode an allowed frozen reason admits. */
export function progressiveStreamingModeForReason(
  reason: SlackProgressiveEligibilityReason,
): ProgressiveStreamingMode {
  return reason === 'final_answer_release' ? 'final_answer' : 'early';
}

function isProgressiveIntentDenialReason(
  value: unknown,
): value is SlackProgressiveIntentDenialReason {
  return value === 'late_declaration' || value === 'repeated_declaration' ||
    value === 'declaration_failed' || value === 'mismatched_declaration' ||
    value === 'non_presentation_tool' || value === 'concurrent_tool' ||
    value === 'structured_output' ||
    value === 'reset' || value === 'identity_conflict' ||
    value === 'persistence_failure' || value === 'runtime_denied';
}

function legacyLifecyclePhase(
  streamState: SlackPresentationStreamState,
): SlackPresentationLifecyclePhase {
  if (streamState === 'finalized') return 'settled';
  if (streamState === 'unknown') return 'recovery_required';
  if (streamState === 'absent') return 'admitted';
  if (streamState === 'finalizing' || streamState === 'fallback' ||
      streamState === 'artifact_delivered') return 'terminal_intended';
  return 'active';
}

function legacyTerminalDelivery(
  presentation: SlackRunPresentationV1 | SlackRunPresentationV2,
): SlackPresentationTerminalDelivery {
  if (presentation.stream.state !== 'finalizing' &&
      presentation.stream.state !== 'fallback' &&
      presentation.stream.state !== 'artifact_delivered' &&
      presentation.stream.state !== 'finalized') {
    return { state: 'none' };
  }
  const certainty = presentation.stream.state === 'artifact_delivered' ||
      presentation.stream.state === 'finalized'
    ? 'acknowledged'
    : 'pending';
  return {
    state: 'intended',
    result: 'legacy',
    operation: {
      operationId: `legacy_terminal_${createHash('sha256')
        .update(`${presentation.runId}\0terminal`)
        .digest('hex')
        .slice(0, 24)}`,
      certainty,
    },
  };
}

function upgradeLegacyPlan(plan: SlackPresentationPlan): SlackPresentationPlanV3 {
  return {
    displayMode: plan.displayMode,
    tasks: plan.tasks.map((task) => {
      if (task.status === 'complete') {
        return {
          id: task.id,
          title: task.title,
          status: 'complete',
          outcome: 'completed',
          detail: 'Completed: legacy task completed.',
        };
      }
      if (task.status === 'error') {
        return {
          id: task.id,
          title: task.title,
          status: 'error',
          outcome: 'failed',
          detail: 'Failed: legacy task failed.',
        };
      }
      return { id: task.id, title: task.title, status: task.status };
    }),
  };
}

function buildPlan(runId: string, labels: readonly string[]): SlackPresentationPlan {
  if (labels.length < 1 || labels.length > 4) {
    throw stateError('invalid_input', 'Native task count must be between one and four.');
  }
  const tasks = labels.map((label, index) => {
    validateLabel(label);
    const digest = createHash('sha256')
      .update(`${runId}\0${index + 1}`)
      .digest('hex')
      .slice(0, 24);
    return {
      id: `task_${digest}_${index + 1}`,
      title: label,
      status: 'pending' as const,
    };
  });
  return { displayMode: tasks.length === 1 ? 'timeline' : 'plan', tasks };
}

function buildPlanV3(runId: string, labels: readonly string[]): SlackPresentationPlanV3 {
  if (labels.length < 2) {
    throw stateError('invalid_input', 'V3 task plans require multiple committed milestones.');
  }
  const legacy = buildPlan(runId, labels);
  return {
    displayMode: legacy.displayMode,
    tasks: legacy.tasks.map(({ id, title }) => ({ id, title, status: 'pending' })),
  };
}

function validateCreateInput(input: SlackRunPresentationCreateInput): void {
  validateId(input.runId, 'Run id');
  validateId(input.turnJobId, 'TurnJob id');
  validateId(input.bindingId, 'Binding id');
  validatePositiveInteger(input.workBindingGeneration, 'Work binding generation');
  validateNonNegativeInteger(input.runFencingToken, 'Run fencing token');
  validateId(input.root.workspaceId, 'Workspace id');
  validateId(input.root.channelId, 'Channel id');
  validateSlackTimestamp(input.root.threadTs, 'Slack root timestamp');
  validateId(input.root.requesterUserId, 'Requester user id');
  if (input.schemaVersion === 3) {
    validateOwner(input.owner);
    validatePositiveInteger(input.sessionGeneration, 'Session generation');
    if (input.currentActivity) {
      validateActivity(input.currentActivity, input.sessionGeneration);
      if (input.currentActivity.operation.certainty !== 'pending') {
        throw stateError('invalid_input', 'Initial activity receipt must be pending.');
      }
    }
    if ('persona' in input && input.persona !== undefined) {
      throw stateError('invalid_input', 'V3 identity must be stored only in the frozen owner.');
    }
  } else if (input.persona) {
    validatePersona(input.persona);
  }
  if (input.taskLabels !== undefined) {
    if (input.schemaVersion === 3) {
      if (input.taskLabels.length > 1) buildPlanV3(input.runId, input.taskLabels);
      else buildPlan(input.runId, input.taskLabels);
    }
    else buildPlan(input.runId, input.taskLabels);
  }
}

function validateTransitionInput(input: SlackPresentationTransitionInput): void {
  validateId(input.runId, 'Run id');
  validatePositiveInteger(input.workBindingGeneration, 'Work binding generation');
  validateNonNegativeInteger(input.runFencingToken, 'Run fencing token');
  validatePositiveInteger(input.expectedProjectionVersion, 'Projection version');
  parseStreamState(input.expectedStreamState);
}

function sameCreateIdentity(
  presentation: SlackRunPresentation,
  input: SlackRunPresentationCreateInput,
): boolean {
  const sharedIdentityMatches = presentation.runId === input.runId &&
    presentation.turnJobId === input.turnJobId &&
    presentation.bindingId === input.bindingId &&
    presentation.workBindingGeneration === input.workBindingGeneration &&
    presentation.runFencingToken === input.runFencingToken &&
    JSON.stringify(presentation.root) === JSON.stringify(input.root);
  if (!sharedIdentityMatches) return false;
  if (input.schemaVersion === 3 || presentation.schemaVersion === 3) {
    if (input.schemaVersion !== 3 || presentation.schemaVersion !== 3) return false;
    const expectedPlan = input.taskLabels && input.taskLabels.length > 1
      ? buildPlanV3(input.runId, input.taskLabels)
      : undefined;
    return presentation.sessionGeneration === input.sessionGeneration &&
      JSON.stringify(presentation.owner) === JSON.stringify(input.owner) &&
      JSON.stringify(presentation.currentActivity) === JSON.stringify(input.currentActivity) &&
      JSON.stringify(presentation.plan) === JSON.stringify(expectedPlan);
  }
  const expectedPlan = input.taskLabels && input.taskLabels.length > 0
    ? buildPlan(input.runId, input.taskLabels)
    : undefined;
  return JSON.stringify(presentation.persona) === JSON.stringify(input.persona) &&
    JSON.stringify(presentation.plan) === JSON.stringify(expectedPlan);
}

function decodePresentation(row: PresentationRow): SlackRunPresentation {
  let value: unknown;
  try {
    value = JSON.parse(row.presentation_json);
  } catch {
    throw stateError('invalid_input', 'Stored presentation JSON is invalid.');
  }
  if (!value || typeof value !== 'object') {
    throw stateError('invalid_input', 'Stored presentation shape is invalid.');
  }
  const presentation = value as SlackRunPresentation;
  if (
    (presentation.schemaVersion !== 1 && presentation.schemaVersion !== 2 &&
      presentation.schemaVersion !== 3) ||
    presentation.runId !== row.run_id ||
    presentation.workBindingGeneration !== row.binding_generation ||
    presentation.runFencingToken !== row.run_fencing_token ||
    presentation.projectionVersion !== row.projection_version ||
    presentation.stream?.state !== row.stream_state ||
    presentation.root?.workspaceId !== row.workspace_id ||
    presentation.root?.channelId !== row.channel_id ||
    (presentation.stream.messageTs ?? null) !== row.message_ts ||
    presentation.repairRequired !== (row.repair_required === 1) ||
    !isPresentationTelemetry(presentation.telemetry)
  ) {
    throw stateError('invalid_input', 'Stored presentation columns do not match payload.');
  }
  if (presentation.stream.priorStreamMessageTs !== undefined) {
    validateSlackTimestamp(presentation.stream.priorStreamMessageTs, 'Retired Slack stream coordinate');
  }
  if (
    (presentation.schemaVersion === 1 &&
      (typeof presentation.features?.progressiveStreaming !== 'boolean' ||
        typeof presentation.features?.nativeTasks !== 'boolean')) ||
    (presentation.schemaVersion === 2 && !isProgressiveIntent(presentation.progressiveIntent)) ||
    (presentation.schemaVersion === 3 && !isStoredV3Presentation(presentation))
  ) {
    throw stateError('invalid_input', 'Stored presentation version payload is invalid.');
  }
  return structuredClone(presentation);
}

function isPresentationTelemetry(value: unknown): value is SlackPresentationTelemetry | undefined {
  if (value === undefined) return true;
  if (!value || typeof value !== 'object') return false;
  const telemetry = value as Record<string, unknown>;
  return Object.keys(telemetry).every((key) =>
    key === 'eligibilityDecidedAt' || key === 'firstProgressiveEffectAt'
  ) && [telemetry.eligibilityDecidedAt, telemetry.firstProgressiveEffectAt].every((entry) =>
    entry === undefined ||
    (typeof entry === 'number' && Number.isSafeInteger(entry) && entry >= 0)
  );
}

function isStoredV3Presentation(
  presentation: SlackRunPresentationV3,
): boolean {
  try {
    validateOwner(presentation.owner);
    validatePositiveInteger(presentation.sessionGeneration, 'Session generation');
    if (!isProgressiveIntent(presentation.progressiveIntent)) return false;
    if (presentation.currentActivity) {
      validateActivity(presentation.currentActivity, presentation.sessionGeneration);
    }
    if (!isActivityProjection(presentation.activityProjection)) return false;
    if (!isLifecyclePhase(presentation.lifecyclePhase) ||
        !isAgentSessionState(presentation.agentSession?.desired) ||
        (presentation.agentSession?.acknowledged !== 'none' &&
          !isAgentSessionState(presentation.agentSession?.acknowledged)) ||
        (presentation.agentSession.disposition !== undefined &&
          presentation.agentSession.disposition !== 'superseded' &&
          presentation.agentSession.disposition !== 'unavailable') ||
        (presentation.agentSession.operation !== undefined &&
          !isOperationReceipt(presentation.agentSession.operation))) return false;
    if (presentation.terminalDelivery?.state === 'intended') {
      if ((presentation.terminalDelivery.result !== 'answer' &&
          presentation.terminalDelivery.result !== 'failure' &&
          presentation.terminalDelivery.result !== 'legacy') ||
          !isOperationReceipt(presentation.terminalDelivery.operation)) return false;
      if (presentation.terminalDelivery.reason !== undefined &&
          (presentation.terminalDelivery.reason !== 'stopped' ||
            presentation.terminalDelivery.result !== 'answer')) return false;
    } else if (presentation.terminalDelivery?.state === 'abandoned') {
      if (presentation.terminalDelivery.result !== 'failure' ||
          !isOperationReceipt(presentation.terminalDelivery.operation) ||
          presentation.terminalDelivery.operation.certainty !== 'failed') return false;
    } else if (presentation.terminalDelivery?.state !== 'none') return false;
    if (presentation.cleanup?.state === 'required') {
      if ((presentation.cleanup.target !== 'activity' &&
          presentation.cleanup.target !== 'agent_session') ||
          !isOperationReceipt(presentation.cleanup.operation)) return false;
    } else if (presentation.cleanup?.state === 'not_required') {
      if (presentation.cleanup.disposition !== undefined &&
          presentation.cleanup.disposition !== 'superseded') return false;
    } else return false;
    if (!isStoredContinuations(presentation.continuations)) return false;
    if (presentation.midRunReplies !== undefined && (
      !Array.isArray(presentation.midRunReplies) ||
      !presentation.midRunReplies.every((reply) =>
        typeof reply?.messageTs === 'string' && Number.isSafeInteger(reply.at) &&
        (reply.posted === undefined || reply.posted === true))
    )) return false;
    if (presentation.repair !== undefined && (
      !Number.isSafeInteger(presentation.repair.attempts) ||
      presentation.repair.attempts < 1 ||
      !Number.isSafeInteger(presentation.repair.nextRetryAt) ||
      presentation.repair.nextRetryAt < 1
    )) return false;
    if (!presentation.compatibility ||
        ![1, 2, 3].includes(presentation.compatibility.sourceSchemaVersion)) return false;
    if (presentation.plan) {
      if (presentation.plan.displayMode !== 'timeline' &&
          presentation.plan.displayMode !== 'plan') return false;
      if (presentation.plan.tasks.length < 1 || presentation.plan.tasks.length > 4) return false;
      if (presentation.compatibility.sourceSchemaVersion === 3 &&
          presentation.plan.tasks.length < 2) return false;
      for (const task of presentation.plan.tasks) {
        validateId(task.id, 'Task id');
        validateLabel(task.title);
        if (task.status !== 'pending' && task.status !== 'in_progress' &&
            task.status !== 'complete' && task.status !== 'error') return false;
        if (task.status === 'complete' || task.status === 'error') {
          if (!isTaskOutcome(task.outcome) || task.detail === undefined) return false;
          if (task.status !== taskProjectionStatus(task.outcome)) return false;
          validateDetail(task.detail);
        } else if (task.outcome !== undefined || task.detail !== undefined) return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

function validateReplySplit(split: SlackReplySplit | undefined): void {
  if (split === undefined) return;
  for (const value of [split.minFirstPartLength, split.firstPartLimit]) {
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 0 ||
        value > MAX_SLACK_CONTINUATION_TEXT_CHARS)) {
      throw stateError('invalid_input', 'Continuation split must be bounded character counts.');
    }
  }
  if (split.maxParts !== undefined && (!Number.isSafeInteger(split.maxParts) ||
      split.maxParts < 1 || split.maxParts > MAX_SLACK_CONTINUATION_PARTS + 1)) {
    throw stateError('invalid_input', 'Continuation split must bound its message count.');
  }
}

function validateContinuationText(text: string): void {
  if (typeof text !== 'string' || text.length < 1 ||
      text.length > MAX_SLACK_CONTINUATION_TEXT_CHARS) {
    throw stateError('invalid_input', 'Continuation text must fit one Slack message.');
  }
}

function validateClosingFact(value: unknown, label: string, optional = true): void {
  if (value === undefined && optional) return;
  if (typeof value !== 'string' ||
      new TextEncoder().encode(value).byteLength > MAX_SLACK_CLOSING_FACT_BYTES) {
    throw stateError('invalid_input', `${label} must be a bounded string.`);
  }
}

/** The footer, native table and completed files the reply's last message carries. */
function validateReplyClosing(closing: SlackReplyClosing): void {
  const footer = closing?.footer;
  if (!footer || typeof footer !== 'object') {
    throw stateError('invalid_input', 'Continuation footer is missing.');
  }
  validateClosingFact(footer.agentName, 'Footer Agent name', false);
  validateId(footer.agentId, 'Footer Agent id');
  validateClosingFact(footer.modelLabel, 'Footer model label');
  validateClosingFact(footer.publicUrl, 'Footer public URL');
  for (const flag of [footer.includeConfigureLink, footer.modelRepair, footer.scheduled]) {
    if (flag !== undefined && typeof flag !== 'boolean') {
      throw stateError('invalid_input', 'Footer flags must be boolean.');
    }
  }
  if (footer.memoryItems !== undefined) {
    if (!Array.isArray(footer.memoryItems) || footer.memoryItems.length > 20) {
      throw stateError('invalid_input', 'Footer memory items must be a bounded list.');
    }
    for (const item of footer.memoryItems) validateClosingFact(item, 'Footer memory item', false);
  }
  if (closing.table !== undefined) {
    const block = closing.table.block as { type?: unknown } | undefined;
    if (!block || (block.type !== 'table' && block.type !== 'data_table') ||
        new TextEncoder().encode(JSON.stringify(closing.table)).byteLength >
          MAX_SLACK_CLOSING_TABLE_BYTES ||
        typeof closing.table.fallbackText !== 'string') {
      throw stateError('invalid_input', 'Continuation table must be a bounded native table.');
    }
  }
  if (closing.components !== undefined) {
    const { components } = closing;
    if (!components || !Array.isArray(components.blocks) || components.blocks.length < 1 ||
        components.blocks.length > MAX_SLACK_CLOSING_COMPONENT_BLOCKS ||
        typeof components.fallbackText !== 'string' ||
        new TextEncoder().encode(JSON.stringify(components)).byteLength > MAX_SLACK_CLOSING_COMPONENT_BYTES ||
        !checkSlackBlocks(components.blocks).ok) {
      throw stateError('invalid_input', 'Continuation components must be bounded, valid Block Kit.');
    }
  }
  if (closing.files !== undefined) {
    if (!Array.isArray(closing.files) || closing.files.length < 1 ||
        closing.files.length > MAX_SLACK_CLOSING_FILES ||
        !closing.files.every((file) =>
          v.is(SlackArtifactReceiptSchema, file) && file.schemaVersion !== 1)) {
      throw stateError('invalid_input', 'Continuation files must be completed receipts.');
    }
  }
}

function isStoredContinuations(value: SlackPresentationContinuations | undefined): boolean {
  if (value === undefined) return true;
  if ((value.state !== 'active' && value.state !== 'delivered' && value.state !== 'abandoned') ||
      !Array.isArray(value.parts) || value.parts.length < 1 ||
      value.parts.length > MAX_SLACK_CONTINUATION_PARTS) return false;
  if (value.shaped !== undefined && value.shaped !== true) return false;
  if (value.headerOverhead !== undefined &&
      (value.headerOverhead !== true || value.shaped !== true)) return false;
  if (value.resplits !== undefined && (!Number.isSafeInteger(value.resplits) ||
      value.resplits < 1 || value.resplits > MAX_SLACK_CONTINUATION_RESPLITS)) return false;
  validateReplySplit(value.split);
  validateReplyClosing(value.closing);
  return value.parts.every((part) => {
    validateContinuationText(part.text);
    if (part.operation !== undefined && !isOperationReceipt(part.operation)) return false;
    if (part.messageTs !== undefined) validateSlackTimestamp(part.messageTs, 'Slack continuation coordinate');
    return (part.messageTs !== undefined) === (part.operation?.certainty === 'acknowledged');
  }) && (value.state !== 'delivered' ||
    value.parts.every((part) => part.operation?.certainty === 'acknowledged'));
}

function requireV3(
  presentation: SlackRunPresentation,
): asserts presentation is SlackRunPresentationV3 {
  if (presentation.schemaVersion !== 3) {
    throw stateError('invalid_transition', 'This mutation requires presentation V3.');
  }
}

function validatePersona(persona: SlackPresentationPersona): void {
  validateLabel(persona.name);
  validatePositiveInteger(persona.avatarRevision, 'Avatar revision');
  if (!/^https:\/\//.test(persona.avatarUrl) || persona.avatarUrl.length > 2_048) {
    throw stateError('invalid_input', 'Avatar URL must be a bounded HTTPS URL.');
  }
}

function validateOwner(owner: SlackPresentationOwner): void {
  if (!owner || (owner.kind !== 'selected_agent' && owner.kind !== 'chickpea' && owner.kind !== 'agent_app')) {
    throw stateError('invalid_input', 'Visible owner is invalid.');
  }
  if (owner.kind === 'selected_agent') {
    if (!owner.persona) {
      throw stateError('invalid_input', 'Selected-Agent owner requires a complete persona.');
    }
    validatePersona(owner.persona);
  } else if ('persona' in owner && owner.persona !== undefined) {
    throw stateError('invalid_input', 'Chickpea owner must use the base-app identity.');
  } else if (owner.kind === 'agent_app' && (typeof owner.agentName !== 'string' || !owner.agentName.trim())) {
    throw stateError('invalid_input', 'Agent-app owner requires the Agent name.');
  }
}

function validateActivity(
  activity: SlackPresentationActivity,
  sessionGeneration: number,
): void {
  if (!isActivityKind(activity?.kind)) {
    throw stateError('invalid_input', 'Activity kind is invalid.');
  }
  validateUserFacingFact(activity.action, 'Activity action', 80);
  validateUserFacingFact(activity.object, 'Activity object', 160);
  if ((activity.family === undefined) !== (activity.phase === undefined) ||
      activity.family !== undefined && !isSemanticTargetFamily(activity.family) ||
      activity.phase !== undefined && !isActivityPhase(activity.phase)) {
    throw stateError('invalid_input', 'Activity semantic telemetry is invalid.');
  }
  if (activity.generation !== sessionGeneration) {
    throw stateError('identity_conflict', 'Activity generation does not match its session.');
  }
  validatePositiveInteger(activity.sequence, 'Activity sequence');
  if (!isOperationReceipt(activity.operation)) {
    throw stateError('invalid_input', 'Activity operation receipt is invalid.');
  }
}

function validateDetail(value: string): void {
  validateUserFacingFact(value, 'Task detail', 480);
  if (hasCredentialLikeContent(value)) {
    throw stateError('invalid_input', 'Task detail cannot contain credential-like content.');
  }
}

function validateUserFacingFact(value: string, label: string, maxBytes: number): void {
  if (typeof value !== 'string' || value.trim() !== value || value.length < 1 ||
      new TextEncoder().encode(value).byteLength > maxBytes ||
      /[\u0000-\u001f\u007f]/.test(value)) {
    throw stateError('invalid_input', `${label} is not bounded user-readable text.`);
  }
}

function isActivityKind(value: unknown): value is SlackPresentationActivityKind {
  return value === 'preparing' || value === 'checking' || value === 'reading' ||
    value === 'writing' || value === 'updating' || value === 'running' ||
    value === 'waiting' || value === 'finishing';
}

function isActivityPhase(value: unknown): value is SemanticActivityPhase {
  return value === 'thinking' || value === 'working' || value === 'reviewing' ||
    value === 'drafting' || value === 'reassessing';
}

function isReceiptCertainty(value: unknown): value is SlackPresentationReceiptCertainty {
  return value === 'pending' || value === 'acknowledged' || value === 'failed' ||
    value === 'unknown';
}

function isOperationReceipt(value: unknown): value is SlackPresentationOperationReceipt {
  if (!value || typeof value !== 'object') return false;
  const receipt = value as Record<string, unknown>;
  try {
    validateId(String(receipt.operationId ?? ''), 'Operation id');
  } catch {
    return false;
  }
  return isReceiptCertainty(receipt.certainty);
}

function transitionReceipt(
  current: SlackPresentationOperationReceipt,
  operationId: string,
  certainty: Exclude<SlackPresentationReceiptCertainty, 'pending'>,
): SlackPresentationOperationReceipt {
  validateId(operationId, 'Operation id');
  if (!isReceiptCertainty(certainty)) {
    throw stateError('invalid_input', 'Receipt certainty is invalid.');
  }
  if (current.operationId !== operationId) {
    throw stateError('identity_conflict', 'Receipt operation identity is mismatched.');
  }
  if (current.certainty === 'acknowledged' || current.certainty === 'failed') {
    throw stateError('terminal_rewrite', 'Known operation receipt is immutable.');
  }
  if (current.certainty === 'unknown' && certainty === 'unknown') {
    throw stateError('invalid_transition', 'Unknown receipt still requires reconciliation.');
  }
  return { operationId, certainty };
}

function isTaskOutcome(value: unknown): value is SlackPresentationTaskOutcome {
  return value === 'completed' || value === 'changed' || value === 'skipped' ||
    value === 'failed' || value === 'not_run';
}

function taskProjectionStatus(
  outcome: SlackPresentationTaskOutcome,
): 'complete' | 'error' {
  return outcome === 'failed' || outcome === 'not_run' ? 'error' : 'complete';
}

function taskOutcomePrefix(outcome: SlackPresentationTaskOutcome): string {
  switch (outcome) {
    case 'completed': return 'Completed:';
    case 'changed': return 'Changed:';
    case 'skipped': return 'Skipped:';
    case 'failed': return 'Failed:';
    case 'not_run': return 'Not run:';
  }
}

function isLifecyclePhase(value: unknown): value is SlackPresentationLifecyclePhase {
  return value === 'admitted' || value === 'active' || value === 'terminal_intended' ||
    value === 'settled' || value === 'recovery_required';
}

function isAgentSessionState(value: unknown): value is SlackPresentationAgentSessionState {
  return value === 'processing' || value === 'active' || value === 'suspended' ||
    value === 'closed';
}

function isActivityProjection(value: unknown): value is SlackPresentationActivityProjection {
  if (!value || typeof value !== 'object') return false;
  const projection = value as Record<string, unknown>;
  if (projection.surface === 'unselected') {
    return projection.state === 'absent' && projection.messageTs === undefined;
  }
  if (projection.surface === 'assistant_status') {
    return (projection.state === 'selected' || projection.state === 'visible' ||
      projection.state === 'unavailable' || projection.state === 'cleared') &&
      projection.messageTs === undefined;
  }
  if (projection.surface !== 'message' ||
      (projection.state !== 'selected' && projection.state !== 'visible' &&
        projection.state !== 'cleared')) return false;
  if (projection.state === 'selected') return projection.messageTs === undefined;
  if (typeof projection.messageTs !== 'string') return false;
  try {
    validateSlackTimestamp(projection.messageTs, 'Activity message timestamp');
    return true;
  } catch {
    return false;
  }
}

function assertLifecycleTransition(
  from: SlackPresentationLifecyclePhase,
  to: SlackPresentationLifecyclePhase,
): void {
  const allowed: Record<SlackPresentationLifecyclePhase, readonly SlackPresentationLifecyclePhase[]> = {
    admitted: ['active', 'terminal_intended', 'recovery_required'],
    active: ['terminal_intended', 'recovery_required'],
    terminal_intended: ['settled', 'recovery_required'],
    recovery_required: ['active', 'terminal_intended', 'settled'],
    settled: [],
  };
  if (!allowed[from].includes(to)) {
    const code = from === 'settled' ? 'terminal_rewrite' : 'invalid_transition';
    throw stateError(code, `Lifecycle cannot move from ${from} to ${to}.`);
  }
}

function v3RepairRequired(presentation: SlackRunPresentationV3): boolean {
  if (presentation.lifecyclePhase === 'recovery_required' ||
      presentation.stream.pendingAppend ||
      presentation.stream.state === 'starting' ||
      presentation.stream.state === 'finalizing' ||
      presentation.stream.state === 'fallback' ||
      presentation.stream.state === 'unknown' ||
      presentation.continuations?.state === 'active') return true;
  const activityReceipt = presentation.currentActivity?.operation;
  const terminalSettled = presentationHasTerminalOutcome(presentation);
  const sharedCleanupSuperseded = presentation.activityProjection.surface ===
      'assistant_status' && presentation.cleanup.state === 'not_required' &&
    presentation.cleanup.disposition === 'superseded';
  if (terminalSettled && (
    presentation.lifecyclePhase !== 'settled' ||
    (presentation.activityProjection.state === 'visible' && !sharedCleanupSuperseded)
  )) return true;
  const receipts = [
    activityReceipt?.certainty === 'failed' && terminalSettled
      ? undefined
      : activityReceipt,
    presentation.agentSession.disposition ? undefined : presentation.agentSession.operation,
    presentation.terminalDelivery.state === 'intended'
      ? presentation.terminalDelivery.operation
      : undefined,
    presentation.cleanup.state === 'required' ? presentation.cleanup.operation : undefined,
  ];
  return receipts.some((receipt) =>
    receipt !== undefined && receipt.certainty !== 'acknowledged'
  );
}

// Web Chat can show the assistant status without a separate session update.
// An unattempted update has no operation. Never infer success from silence
// after an attempt, or while a title change is still in flight.
export function workspaceOpeningSettled({ title, agentSession: session }: SlackRunPresentationV3): boolean {
  return (!title || title.outcome === 'set' || title.outcome === 'failed') &&
    session.desired === 'processing' && session.disposition === undefined &&
    ((session.acknowledged === 'processing' && session.operation?.certainty === 'acknowledged') ||
      (session.acknowledged === 'none' && session.operation === undefined));
}

// An acknowledged opening status may already be visible. A suggested
// plan carries no native task chunks until one of its tasks changes.
export function allowsFirstWorkspacePost(p: SlackRunPresentationV3, operationId: string): boolean {
  const { agentSession: session, currentActivity: activity, progressiveEligibility: eligibility } = p;
  return isDeepStrictEqual(p.compatibility, { sourceSchemaVersion: 3 }) &&
    (p.owner.kind === 'agent_app' || p.owner.kind === 'selected_agent') &&
    (p.lifecyclePhase === 'admitted' || p.lifecyclePhase === 'active') &&
    isDeepStrictEqual(p.stream, { state: 'absent', acknowledgedByteLength: 0, slackAppendCursor: 0 }) &&
    isDeepStrictEqual(p.terminalDelivery, { state: 'none' }) &&
    isDeepStrictEqual(p.cleanup, { state: 'not_required' }) &&
    p.continuations === undefined && p.midRunReplies === undefined && p.repair === undefined && !p.repairRequired &&
    workspaceOpeningSettled(p) &&
    (!p.plan || p.plan.tasks.every(task =>
      task.status === 'pending' && task.outcome === undefined && task.detail === undefined)) &&
    p.telemetry?.firstProgressiveEffectAt === undefined &&
    isDeepStrictEqual(p.progressiveIntent, { status: 'unresolved' }) &&
    (eligibility.status === 'pending' || (eligibility.status === 'frozen' && eligibility.allowed === false)) &&
    isDeepStrictEqual(p.activityProjection, { surface: 'assistant_status', state: 'visible' }) &&
    activity?.generation === p.sessionGeneration && activity.operation.certainty === 'acknowledged' &&
    activity.operation.operationId !== operationId && session.operation?.operationId !== operationId;
}

/** An admitted V3 presentation nothing has been shown for or intended through yet. */
export function presentationUnstarted(presentation: SlackRunPresentationV3): boolean {
  return presentation.lifecyclePhase === 'admitted' &&
    presentation.stream.state === 'absent' && presentation.stream.messageTs === undefined &&
    presentation.terminalDelivery.state === 'none' &&
    presentation.agentSession.operation === undefined &&
    presentation.agentSession.disposition === undefined &&
    presentation.activityProjection.surface === 'unselected' &&
    presentation.cleanup.state === 'not_required' &&
    presentation.continuations === undefined;
}

export function presentationHasTerminalOutcome(
  presentation: SlackRunPresentationV3,
): boolean {
  return presentation.terminalDelivery.state === 'abandoned' ||
    presentation.terminalDelivery.state === 'intended' &&
      presentation.terminalDelivery.operation.certainty === 'acknowledged';
}

/**
 * Leave a stream that can no longer carry the terminal (sealed, lost, or
 * never located) so the approved terminal posts once as a fresh message
 * through the fallback route. Repair stays visible until that post has an
 * exact receipt.
 */
function abandonStreamForFreshFinal(next: SlackRunPresentation): SlackRunPresentation {
  next.stream = {
    state: 'fallback',
    acknowledgedByteLength: 0,
    slackAppendCursor: 0,
    presentationOutcome: 'terminal_only',
  };
  next.repairRequired = true;
  return next;
}

function requireState(
  presentation: SlackRunPresentation,
  expected: SlackPresentationStreamState,
): void {
  if (presentation.stream.state === 'finalized') {
    throw stateError('terminal_rewrite', 'A finalized presentation is immutable.');
  }
  if (presentation.stream.state !== expected) {
    throw stateError('invalid_transition', `Presentation is not ${expected}.`);
  }
}

function validateId(value: string, label: string): void {
  if (typeof value !== 'string' || value.length < 1 || value.length > 200 ||
      /[\u0000-\u001f\u007f]/.test(value)) {
    throw stateError('invalid_input', `${label} is invalid.`);
  }
}

function validateLabel(value: string): void {
  if (typeof value !== 'string' || value.trim() !== value || value.length < 1 ||
      new TextEncoder().encode(value).byteLength > 240 ||
      /[\u0000-\u001f\u007f]/.test(value)) {
    throw stateError('invalid_input', 'Native task title is invalid.');
  }
}

function validateSlackTimestamp(value: string, label: string): void {
  if (typeof value !== 'string' || !/^\d{1,16}\.\d{1,16}$/.test(value)) {
    throw stateError('invalid_input', `${label} is invalid.`);
  }
}

function validatePosition(position: { batch: number; index: number }): void {
  validateNonNegativeInteger(position.batch, 'Flue batch position');
  validateNonNegativeInteger(position.index, 'Flue index position');
}

function comparePosition(
  left: { batch: number; index: number },
  right: { batch: number; index: number },
): number {
  return left.batch === right.batch ? left.index - right.index : left.batch - right.batch;
}

function validateHash(value: string, label: string): void {
  if (!/^[a-f0-9]{64}$/.test(value)) {
    throw stateError('invalid_input', `${label} is invalid.`);
  }
}

function validatePositiveInteger(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw stateError('invalid_input', `${label} is invalid.`);
  }
}

function validateNonNegativeInteger(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw stateError('invalid_input', `${label} is invalid.`);
  }
}

function boundedLimitValue(limit: number): number {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) {
    throw stateError('invalid_input', 'Presentation query limit is invalid.');
  }
  return limit;
}

function slackReadBudgetTable(method: SlackReadMethod): SlackNamedBudgetTable {
  if (!Object.hasOwn(SLACK_READ_BUDGET_TABLES, method)) {
    throw stateError('invalid_input', 'Slack read method is invalid.');
  }
  return SLACK_READ_BUDGET_TABLES[method];
}

function validateBudgetPolicy(policy: SlackAppendBudgetPolicy): void {
  if (!Number.isSafeInteger(policy.capacity) || policy.capacity < 1 || policy.capacity > 100 ||
      !Number.isSafeInteger(policy.refillWindowMs) ||
      policy.refillWindowMs < 250 || policy.refillWindowMs > 60_000) {
    throw stateError('invalid_input', 'Slack append budget policy is invalid.');
  }
}

function assertBudgetPolicy(row: BudgetRow, policy: SlackAppendBudgetPolicy): void {
  if (row.capacity !== policy.capacity || row.refill_window_ms !== policy.refillWindowMs) {
    throw stateError('budget_policy_conflict', 'Slack append budget policy is already frozen.');
  }
}

function parseStreamState(value: unknown): SlackPresentationStreamState {
  if (
    value === 'absent' || value === 'starting' || value === 'streaming' ||
    value === 'reconciling' || value === 'finalizing' ||
    value === 'artifact_delivered' || value === 'finalized' ||
    value === 'fallback' || value === 'unknown'
  ) return value;
  throw stateError('invalid_input', 'Presentation stream state is invalid.');
}

function stateError(
  code: SlackPresentationStateErrorCode,
  message: string,
): SlackPresentationStateError {
  return new SlackPresentationStateError(code, message);
}
