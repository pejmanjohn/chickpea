/**
 * The Work Board: durable, channel-neutral coordination records (tasks,
 * leases, dependencies, a message timeline, an ordered event log and a Slack
 * projection outbox). These types cross the state store's `boardExecute` RPC,
 * so `contracts/rpc-surface.json` freezes them: add optional fields and union
 * members only.
 */

declare const boardTaskIdBrand: unique symbol;
declare const boardMessageIdBrand: unique symbol;
declare const boardOutboxIdBrand: unique symbol;

export type BoardTaskId = string & { readonly [boardTaskIdBrand]: true };
export type BoardMessageId = string & { readonly [boardMessageIdBrand]: true };
export type BoardOutboxId = string & { readonly [boardOutboxIdBrand]: true };

export type BoardTaskMode = 'live' | 'practice';
export type BoardSourceVisibility = 'public' | 'private' | 'unknown';

export type BoardScope =
  | { readonly kind: 'channel'; readonly workspaceId: string; readonly channelId: string }
  | { readonly kind: 'personal'; readonly organizationId: string; readonly ownerMembershipId: string };

/**
 * Authority is always keyed on verified `membershipId` (or `agentId`).
 * `holderLabel` is client-chosen session/display metadata only, never a security boundary.
 */
export type BoardActor =
  /** `label` is the verified member's name; `holderLabel`, when given, names their session beside it. */
  | { readonly kind: 'member'; readonly membershipId: string; readonly label: string; readonly holderLabel?: string }
  /** `name` is the verified member's name; `holderLabel` is only what the session calls itself. */
  | {
      readonly kind: 'external_client';
      readonly membershipId: string;
      readonly holderLabel: string;
      readonly clientId: string;
      readonly name?: string;
    }
  | { readonly kind: 'agent'; readonly agentId: string; readonly label: string }
  | { readonly kind: 'system'; readonly label: string };

export type BoardAssignee =
  | { readonly kind: 'unassigned' }
  | { readonly kind: 'agent'; readonly agentId: string }
  | { readonly kind: 'member'; readonly membershipId: string };

export type BoardSlackSpeaker =
  | { readonly kind: 'installation' }
  | { readonly kind: 'agent_app'; readonly agentId: string };

export type BoardSlackBinding = {
  readonly workspaceId: string;
  readonly channelId: string;
  readonly threadTs: string;
  /** Plain Block Kit status card message ts (NOT a UiSurfaceRecord). */
  readonly cardMessageTs?: string;
  /** Bot that posted the first Slack message; persisted at first post so chat.update and modals stay consistent. */
  readonly speaker?: BoardSlackSpeaker;
};

export type BoardQuestion = {
  readonly id: string;
  /** Empty once retention purges the task's content. */
  readonly text: string;
  readonly askedBy: BoardActor;
  readonly askedAt: number;
  readonly askMessageTs?: string;
};

export type BoardProgress = { readonly text: string; readonly percent?: number; readonly at: number };

/**
 * - `open`: available (or blocked on `dependsOn`).
 * - `claimed`: held with an active work lease (default 15m, max 4h).
 * - `needs_input`: held while waiting on a human answer; the work lease is
 *   paused, bounded by `expiresAt` (7 days, the ask card's lifetime) so an
 *   abandoned ask never locks a task forever.
 * - `done` / `cancelled` / `failed`: terminal.
 */
export type BoardTaskState = 'open' | 'claimed' | 'needs_input' | 'done' | 'cancelled' | 'failed';

export type BoardTaskLifecycle =
  | { readonly state: 'open' }
  | {
      readonly state: 'claimed';
      readonly claimedBy: BoardActor;
      readonly claimedAt: number;
      readonly leaseExpiresAt: number;
      readonly progress?: BoardProgress;
    }
  | {
      readonly state: 'needs_input';
      readonly claimedBy: BoardActor;
      readonly claimedAt: number;
      readonly expiresAt: number;
      readonly progress?: BoardProgress;
      readonly question: BoardQuestion;
    }
  | {
      readonly state: 'done';
      readonly completedBy: BoardActor;
      readonly completedAt: number;
      readonly outcome?: string;
    }
  | {
      readonly state: 'cancelled';
      readonly closedBy: BoardActor;
      readonly closedAt: number;
      readonly reason?: string;
    }
  | {
      readonly state: 'failed';
      readonly closedBy: BoardActor;
      readonly closedAt: number;
      readonly reason?: string;
    };

export interface BoardTask {
  readonly id: BoardTaskId;
  readonly organizationId: string;
  readonly scope: BoardScope;
  readonly sourceVisibility: BoardSourceVisibility;
  readonly mode: BoardTaskMode;
  readonly title: string;
  readonly body?: string;
  readonly labels: Readonly<Record<string, string>>;
  readonly assignee: BoardAssignee;
  readonly dependsOn: readonly BoardTaskId[];
  readonly slackBinding?: BoardSlackBinding;
  readonly createdBy: BoardActor;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly lastActivityAt: number;
  readonly bodyPurgedAt: number | null;
  readonly lifecycle: BoardTaskLifecycle;
}

/** Derived read view: expired leases and expired asks are derived on read, never written on read. */
export interface BoardTaskView extends BoardTask {
  readonly effectiveState: BoardTaskState;
  readonly ready: boolean;
  readonly blockedBy: readonly BoardTaskId[];
  readonly messageCount: number;
}

/** One row per mutation, so the timeline doubles as the idempotency record. */
export type BoardMessageKind =
  | 'claim'
  | 'progress'
  | 'note'
  | 'release'
  | 'question'
  | 'answer'
  | 'outcome'
  | 'cancel'
  | 'fail'
  | 'system';

export interface BoardMessage {
  readonly id: BoardMessageId;
  readonly taskId: BoardTaskId;
  /** Its place in the task's timeline, from 1 in write order: a reader's cursor. Absent from a store that predates it. */
  readonly seq?: number;
  readonly author: BoardActor;
  readonly kind: BoardMessageKind;
  /** Absent after retention purges the body. */
  readonly text?: string;
  readonly data?: Readonly<Record<string, unknown>>;
  readonly createdAt: number;
}

export type BoardEventType =
  | 'task.created'
  | 'task.claimed'
  | 'task.released'
  | 'task.progress'
  | 'task.note'
  | 'task.asked'
  | 'task.answered'
  | 'task.ask_failed'
  | 'task.completed'
  | 'task.cancelled'
  | 'task.failed';

export interface BoardEvent {
  readonly seq: number;
  readonly organizationId: string;
  readonly type: BoardEventType;
  readonly taskId: BoardTaskId;
  readonly scope: BoardScope;
  readonly actor: BoardActor;
  readonly summary: string;
  readonly detail?: Readonly<Record<string, unknown>>;
  readonly createdAt: number;
}

export type BoardOutboxKind = 'card' | 'ask_post' | 'complete_post';
export type BoardOutboxStatus = 'pending' | 'delivered' | 'failed' | 'cancelled';

export interface BoardOutboxRow {
  readonly id: BoardOutboxId;
  readonly organizationId: string;
  readonly taskId: BoardTaskId;
  readonly kind: BoardOutboxKind;
  /** Host-derived: `card`, `ask:<questionId>` or `complete`; never a client's key. */
  readonly idempotencyKey: string;
  readonly payload?: Readonly<Record<string, unknown>>;
  readonly status: BoardOutboxStatus;
  /** Raised each time a mutation re-arms the row, so a delivery settles only the arming it rendered. */
  readonly revision: number;
  readonly attempts: number;
  readonly nextAttemptAt: number;
  readonly workspaceId: string;
  readonly channelId: string;
  readonly threadTs: string;
  readonly postedMessageTs?: string;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly settledAt?: number;
}

// ── Inputs ────────────────────────────────────────────────────────────────

/** Every mutation carries the caller's verified actor, the time and a required idempotency key. */
interface BoardMutationBase {
  readonly organizationId: string;
  readonly actor: BoardActor;
  readonly idempotencyKey: string;
  readonly at: number;
}

export interface CreateBoardTaskInput extends BoardMutationBase {
  readonly scope: BoardScope;
  readonly sourceVisibility: BoardSourceVisibility;
  readonly mode?: BoardTaskMode;
  readonly title: string;
  readonly body?: string;
  readonly labels?: Readonly<Record<string, string>>;
  readonly assignee?: BoardAssignee;
  readonly dependsOn?: readonly BoardTaskId[];
  /** A bound task gets one converging Slack status card in its thread. */
  readonly slackBinding?: Pick<BoardSlackBinding, 'workspaceId' | 'channelId' | 'threadTs'>;
  /**
   * A Channel task with no thread yet: its card opens a new thread in the
   * Channel, and that message's ts becomes the binding's `threadTs` once
   * Slack posts it. Until then the task reads with no `slackBinding`.
   */
  readonly postToSlack?: boolean;
}

export interface ClaimBoardTaskInput extends BoardMutationBase {
  readonly taskId: BoardTaskId;
  readonly leaseSeconds?: number;
}

/** Narrows a list or a claim of the next task: each field given must match. */
export interface BoardTaskFilter {
  /**
   * Only tasks with this assignee. A claim of the next task without one takes
   * only an unassigned task or one assigned to its own actor.
   */
  readonly assignee?: BoardAssignee;
  /** Every label named, with that value. */
  readonly labels?: Readonly<Record<string, string>>;
}

/** Claims the oldest ready task that matches, or nothing. */
export interface ClaimNextBoardTaskInput extends BoardMutationBase, BoardTaskFilter {
  /** Required: the scopes the caller may claim from. */
  readonly scopes: readonly BoardScopeFilter[];
  readonly leaseSeconds?: number;
}

export type BoardUpdateAction = 'progress' | 'note' | 'release' | 'cancel' | 'fail';

export interface UpdateBoardTaskInput extends BoardMutationBase {
  readonly taskId: BoardTaskId;
  readonly action: BoardUpdateAction;
  /** Progress text, a note, or the reason for release, cancel or fail. */
  readonly text?: string;
  readonly percent?: number;
  /** Structured detail kept on the timeline message. */
  readonly data?: Readonly<Record<string, unknown>>;
  /**
   * The caller verified authority beyond holding the task (an Owner or Admin,
   * or the task's creator), so `release`, `cancel` and `fail` may act on a
   * task it does not hold. The store never decides authority itself.
   */
  readonly override?: boolean;
}

export interface AskBoardTaskInput extends BoardMutationBase {
  readonly taskId: BoardTaskId;
  readonly question: string;
}

export interface AnswerBoardTaskInput extends BoardMutationBase {
  readonly taskId: BoardTaskId;
  readonly questionId: string;
  readonly answer: string;
  readonly leaseSeconds?: number;
}

export interface CompleteBoardTaskInput extends BoardMutationBase {
  readonly taskId: BoardTaskId;
  readonly outcome?: string;
  /** Structured detail kept on the timeline message. */
  readonly data?: Readonly<Record<string, unknown>>;
}

/** A due outbox row with its task as it is now: what one delivery renders. */
export interface BoardOutboxDelivery {
  readonly row: BoardOutboxRow;
  readonly task: BoardTaskView;
  /** A post waiting on its card's thread, whose card settled failed or cancelled: no thread will open for it. */
  readonly cardClosed?: true;
}

/** Slack took a post or an update. Settles the row only while `revision` is still its arming. */
export interface RecordBoardOutboxDeliveryInput {
  readonly outboxId: BoardOutboxId;
  readonly revision: number;
  readonly at: number;
  /** The message the post made, or the card message the update edited. */
  readonly postedMessageTs: string;
  /** The bot that posted, kept on the task's binding at its first post so every later edit uses it. */
  readonly speaker?: BoardSlackSpeaker;
}

/** Slack did not take a delivery: try again at `nextAttemptAt`, or settle `failed` when `terminal`. */
export interface RecordBoardOutboxRetryInput {
  readonly outboxId: BoardOutboxId;
  readonly revision: number;
  readonly at: number;
  readonly nextAttemptAt: number;
  readonly terminal: boolean;
}

export interface FailBoardAskPostInput {
  readonly outboxId: BoardOutboxId;
  readonly at: number;
  /** Logged on the task's system message; never Slack's raw error text. */
  readonly failureCode: string;
}

export interface ListBoardTasksInput extends BoardTaskFilter {
  readonly organizationId: string;
  /** Required: a caller names exactly the scopes it may see. */
  readonly scopes: readonly BoardScopeFilter[];
  readonly states?: readonly BoardTaskState[];
  /** Only tasks open now with every task they wait on done. */
  readonly ready?: boolean;
  /** Only personal tasks and Channel tasks created public: what a member may ever see. */
  readonly publicChannelOnly?: boolean;
  readonly limit?: number;
  readonly cursor?: string;
  readonly at: number;
}

export type BoardScopeFilter =
  | { readonly kind: 'channel'; readonly workspaceId: string; readonly channelId: string }
  | { readonly kind: 'personal'; readonly ownerMembershipId: string };

export interface BoardTaskPage {
  readonly tasks: readonly BoardTaskView[];
  readonly nextCursor?: string;
}

export interface ListBoardEventsInput {
  readonly organizationId: string;
  /** Required: a caller names exactly the scopes it may see. */
  readonly scopes: readonly BoardScopeFilter[];
  readonly taskId?: BoardTaskId;
  readonly afterSeq?: number;
  readonly limit?: number;
}

export interface BoardMutationResult {
  readonly task: BoardTaskView;
  /** True when the idempotency key matched an earlier mutation and nothing was written. */
  readonly replayed: boolean;
}

export interface BoardPurgeResult {
  readonly tasksPurged: number;
  readonly eventsPruned: number;
}

// ── RPC ───────────────────────────────────────────────────────────────────

/** Read kinds are named `get_*` / `list_*`, so a disconnected read replays and a mutation never does. */
export type BoardExecuteRequest =
  | { readonly kind: 'get_task'; readonly organizationId: string; readonly taskId: BoardTaskId; readonly at: number }
  | { readonly kind: 'list_tasks'; readonly input: ListBoardTasksInput }
  | {
      readonly kind: 'list_messages';
      readonly organizationId: string;
      readonly taskId: BoardTaskId;
      readonly limit?: number;
      /** The messages after this `seq`, oldest first; without it, the newest. */
      readonly afterSeq?: number;
    }
  | { readonly kind: 'list_events'; readonly input: ListBoardEventsInput }
  | { readonly kind: 'get_next_outbox_due_at' }
  | { readonly kind: 'list_due_outbox'; readonly at: number; readonly limit?: number }
  | { readonly kind: 'record_outbox_delivery'; readonly input: RecordBoardOutboxDeliveryInput }
  | { readonly kind: 'record_outbox_retry'; readonly input: RecordBoardOutboxRetryInput }
  | { readonly kind: 'create_task'; readonly input: CreateBoardTaskInput }
  | { readonly kind: 'claim_task'; readonly input: ClaimBoardTaskInput }
  | { readonly kind: 'claim_next_task'; readonly input: ClaimNextBoardTaskInput }
  | { readonly kind: 'update_task'; readonly input: UpdateBoardTaskInput }
  | { readonly kind: 'ask_task'; readonly input: AskBoardTaskInput }
  | { readonly kind: 'answer_task'; readonly input: AnswerBoardTaskInput }
  | { readonly kind: 'complete_task'; readonly input: CompleteBoardTaskInput }
  | { readonly kind: 'fail_ask_post'; readonly input: FailBoardAskPostInput }
  | { readonly kind: 'cancel_pending_outbox'; readonly at: number }
  | { readonly kind: 'purge_expired_bodies'; readonly at: number; readonly retentionDays?: number };

export type BoardExecuteResponse =
  | { readonly kind: 'task'; readonly task: BoardTaskView | null }
  | { readonly kind: 'task_page'; readonly page: BoardTaskPage }
  | { readonly kind: 'messages'; readonly messages: readonly BoardMessage[] }
  | { readonly kind: 'events'; readonly events: readonly BoardEvent[] }
  | { readonly kind: 'due_at'; readonly dueAt: number | null }
  | { readonly kind: 'outbox'; readonly deliveries: readonly BoardOutboxDelivery[] }
  | { readonly kind: 'mutation'; readonly result: BoardMutationResult }
  /** A claim of the next task: null when none was ready. */
  | { readonly kind: 'claim_next'; readonly result: BoardMutationResult | null }
  | { readonly kind: 'count'; readonly count: number }
  | { readonly kind: 'purge'; readonly result: BoardPurgeResult };

/** The async port every caller holds: SQLite on Node, the state store's RPC on Cloudflare. */
export interface BoardStore {
  getTask(organizationId: string, taskId: BoardTaskId, at: number): Promise<BoardTaskView | undefined>;
  listTasks(input: ListBoardTasksInput): Promise<BoardTaskPage>;
  listMessages(organizationId: string, taskId: BoardTaskId, limit?: number, afterSeq?: number): Promise<readonly BoardMessage[]>;
  listEvents(input: ListBoardEventsInput): Promise<readonly BoardEvent[]>;
  /** When the next post the drain delivers is due. */
  nextOutboxDueAt(): Promise<number | undefined>;
  /** Card, ask and completion posts due by `at`, oldest first and a card before its task's other posts. */
  listDueOutbox(at: number, limit?: number): Promise<readonly BoardOutboxDelivery[]>;
  /**
   * 1 when the row settled `delivered`, 0 when a later arming had already
   * replaced the one delivered. An ask post's message becomes its question's
   * `askMessageTs` while the task still waits on that question.
   */
  recordOutboxDelivery(input: RecordBoardOutboxDeliveryInput): Promise<number>;
  /** 1 when the row took the retry or settled `failed`, 0 when a later arming had replaced it. */
  recordOutboxRetry(input: RecordBoardOutboxRetryInput): Promise<number>;
  createTask(input: CreateBoardTaskInput): Promise<BoardMutationResult>;
  claimTask(input: ClaimBoardTaskInput): Promise<BoardMutationResult>;
  /** Undefined when no task in the scopes is ready and matches. */
  claimNextTask(input: ClaimNextBoardTaskInput): Promise<BoardMutationResult | undefined>;
  updateTask(input: UpdateBoardTaskInput): Promise<BoardMutationResult>;
  askTask(input: AskBoardTaskInput): Promise<BoardMutationResult>;
  answerTask(input: AnswerBoardTaskInput): Promise<BoardMutationResult>;
  completeTask(input: CompleteBoardTaskInput): Promise<BoardMutationResult>;
  failAskPost(input: FailBoardAskPostInput): Promise<BoardMutationResult>;
  cancelPendingOutbox(at: number): Promise<number>;
  purgeExpiredBodies(at: number, retentionDays?: number): Promise<BoardPurgeResult>;
  close?(): void;
}
