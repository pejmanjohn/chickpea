import { randomUUID } from 'node:crypto';

import { promisify } from '../state/async-facade.ts';
import { openStateDb, resolveStateDbPath } from '../state/node-state-db.ts';
import type { SqlParam, StateDb } from '../state/state-db.ts';
import { DEFAULT_RUN_BODY_RETENTION_DAYS } from '../work/retention.ts';
import {
  actorPrincipal,
  applyTransition,
  blockedBy,
  effectiveState,
  isTerminal,
  leaseMs,
  sameActor,
  type BoardTransition,
} from './lifecycle.ts';
import { BoardError } from './errors.ts';
import { installBoardSchema } from './schema.ts';
import {
  type AnswerBoardTaskInput,
  type AskBoardTaskInput,
  type BoardActor,
  type BoardAssignee,
  type BoardEvent,
  type BoardEventType,
  type BoardExecuteRequest,
  type BoardExecuteResponse,
  type BoardMessage,
  type BoardMessageId,
  type BoardMessageKind,
  type BoardMutationResult,
  type BoardOutboxDelivery,
  type BoardOutboxId,
  type BoardOutboxKind,
  type BoardOutboxRow,
  type BoardOutboxStatus,
  type BoardPurgeResult,
  type BoardQuestion,
  type BoardScope,
  type BoardScopeFilter,
  type BoardSlackBinding,
  type BoardSlackSpeaker,
  type BoardSourceVisibility,
  type BoardStore,
  type BoardTask,
  type BoardTaskId,
  type BoardTaskFilter,
  type BoardTaskLifecycle,
  type BoardTaskMode,
  type BoardTaskPage,
  type BoardTaskState,
  type BoardTaskView,
  type ClaimBoardTaskInput,
  type ClaimNextBoardTaskInput,
  type CompleteBoardTaskInput,
  type CreateBoardTaskInput,
  type FailBoardAskPostInput,
  type ListBoardEventsInput,
  type ListBoardTasksInput,
  type RecordBoardOutboxDeliveryInput,
  type RecordBoardOutboxRetryInput,
  type UpdateBoardTaskInput,
} from './types.ts';

const DAY_MS = 24 * 60 * 60 * 1_000;
const MAX_ID = 128;
const MAX_LABEL = 200;
const MAX_TITLE = 200;
const MAX_BODY = 20_000;
const MAX_TEXT = 4_000;
const MAX_DATA = 8_000;
const MAX_KEY = 256;
const MAX_LABELS = 20;
const MAX_LABEL_KEY = 64;
const MAX_LABEL_VALUE = 256;
const MAX_DEPENDS_ON = 20;
const MAX_SCOPES = 40;
const TASKS_DEFAULT_LIMIT = 50;
const TASKS_MAX_LIMIT = 100;
const MESSAGES_DEFAULT_LIMIT = 50;
const MESSAGES_MAX_LIMIT = 200;
const EVENTS_DEFAULT_LIMIT = 100;
const EVENTS_MAX_LIMIT = 500;
const OUTBOX_DEFAULT_LIMIT = 20;
const OUTBOX_MAX_LIMIT = 100;
const MAX_SLACK_TS = 64;
const PURGE_TASK_BATCH = 100;
const PRUNE_EVENT_BATCH = 1_000;
/** Durable Object SQLite binds at most 100 parameters per statement. */
const IN_CHUNK = 90;
const FAILURE_CODE = /^[a-z][a-z0-9_]{2,63}$/;
const SLACK_TS = /^\d{1,12}\.\d{1,8}$/;

const STATES: readonly BoardTaskState[] = ['open', 'claimed', 'needs_input', 'done', 'cancelled', 'failed'];
const VISIBILITIES: readonly BoardSourceVisibility[] = ['public', 'private', 'unknown'];
const MODES: readonly BoardTaskMode[] = ['live', 'practice'];
const SYSTEM_ACTOR: BoardActor = { kind: 'system', label: 'Work board' };
const ASK_FAILED_TEXT = 'Slack could not deliver the question, so the task is back with its holder.';
const ASK_CANCELLED_TEXT = 'The question was never posted to Slack, so the task is back with its holder.';

export interface BoardStoreOptions {
  /** Days of inactivity before a task's bodies are purged; the run-body rule's 30 by default. */
  readonly retentionDays?: number;
  /** Lower caps, for tests. */
  readonly limits?: Partial<BoardLimits>;
}

/** How much one organization keeps open at once, and how long one task's timeline grows. */
export interface BoardLimits {
  /** Tasks not yet done, cancelled or failed, in one organization. */
  readonly openTasksPerOrganization: number;
  /** Tasks not yet closed in one Channel, or one person's own. */
  readonly openTasksPerScope: number;
  readonly messagesPerTask: number;
}

export const BOARD_LIMITS: BoardLimits = { openTasksPerOrganization: 2_000, openTasksPerScope: 500, messagesPerTask: 1_000 };

/**
 * Writes that add work count against a task's message cap. Closing and
 * handing back always fit, so a task at its cap can still be closed and free
 * its open-task slot.
 */
const MESSAGE_CAPPED: ReadonlySet<BoardTransition['kind']> = new Set(['claim', 'progress', 'note', 'ask']);

/** What one task mutation writes besides the lifecycle. */
interface MutationStep {
  readonly kind: BoardMessageKind;
  readonly transition: BoardTransition;
  readonly text?: string;
  readonly data?: Record<string, unknown>;
  readonly event: BoardEventType;
  readonly summary: string;
  readonly detail?: Record<string, unknown>;
  /** The task's Slack card shows the state change. */
  readonly card: boolean;
  readonly outbox?: { readonly kind: BoardOutboxKind; readonly key: string; readonly payload: Record<string, unknown> };
}

interface TaskMutationInput {
  readonly organizationId: string;
  readonly taskId: BoardTaskId;
  readonly actor: BoardActor;
  readonly idempotencyKey: string;
  readonly at: number;
}

/**
 * The board's SQL, synchronous so it runs inside the state Durable Object's
 * transactions and over Node SQLite alike. Reads derive lease and ask expiry
 * and never write; every mutation is one transaction keyed by its caller's
 * idempotency key.
 */
export class BoardStoreLogic {
  private readonly retentionDays: number;
  private readonly limits: BoardLimits;

  constructor(
    private readonly db: StateDb,
    options: BoardStoreOptions = {},
  ) {
    this.retentionDays = retentionDaysOf(options.retentionDays ?? DEFAULT_RUN_BODY_RETENTION_DAYS);
    this.limits = { ...BOARD_LIMITS, ...options.limits };
    installBoardSchema(db);
  }

  execute(request: BoardExecuteRequest): BoardExecuteResponse {
    switch (request.kind) {
      case 'get_task':
        return { kind: 'task', task: this.getTask(request.organizationId, request.taskId, request.at) ?? null };
      case 'list_tasks':
        return { kind: 'task_page', page: this.listTasks(request.input) };
      case 'list_messages':
        return {
          kind: 'messages',
          messages: this.listMessages(request.organizationId, request.taskId, request.limit, request.afterSeq),
        };
      case 'list_events':
        return { kind: 'events', events: this.listEvents(request.input) };
      case 'get_next_outbox_due_at':
        return { kind: 'due_at', dueAt: this.nextOutboxDueAt() ?? null };
      case 'list_due_outbox':
        return { kind: 'outbox', deliveries: this.listDueOutbox(request.at, request.limit) };
      case 'record_outbox_delivery':
        return { kind: 'count', count: this.recordOutboxDelivery(request.input) };
      case 'record_outbox_retry':
        return { kind: 'count', count: this.recordOutboxRetry(request.input) };
      case 'create_task':
        return { kind: 'mutation', result: this.createTask(request.input) };
      case 'claim_task':
        return { kind: 'mutation', result: this.claimTask(request.input) };
      case 'claim_next_task':
        return { kind: 'claim_next', result: this.claimNextTask(request.input) ?? null };
      case 'update_task':
        return { kind: 'mutation', result: this.updateTask(request.input) };
      case 'ask_task':
        return { kind: 'mutation', result: this.askTask(request.input) };
      case 'answer_task':
        return { kind: 'mutation', result: this.answerTask(request.input) };
      case 'complete_task':
        return { kind: 'mutation', result: this.completeTask(request.input) };
      case 'fail_ask_post':
        return { kind: 'mutation', result: this.failAskPost(request.input) };
      case 'cancel_pending_outbox':
        return { kind: 'count', count: this.cancelPendingOutbox(request.at) };
      case 'purge_expired_bodies':
        return { kind: 'purge', result: this.purgeExpiredBodies(request.at, request.retentionDays) };
      default:
        throw new BoardError('board_unknown_operation', 'The work board does not know that operation yet.', {
          kind: String((request as { kind?: unknown }).kind),
        });
    }
  }

  // ── Reads ───────────────────────────────────────────────────────────────

  getTask(organizationId: string, taskId: BoardTaskId, at: number): BoardTaskView | undefined {
    const task = this.findTask(organizationId, taskId);
    return task ? this.views([task], at)[0] : undefined;
  }

  listTasks(input: ListBoardTasksInput): BoardTaskPage {
    requireId(input.organizationId, 'organizationId');
    requireTime(input.at);
    const limit = boundedLimit(input.limit, TASKS_DEFAULT_LIMIT, TASKS_MAX_LIMIT);
    const where: string[] = ['organization_id = ?', SCOPE_MATCH_SQL];
    const params: SqlParam[] = [input.organizationId, scopesParam(input.scopes)];
    if (input.states !== undefined) {
      if (!Array.isArray(input.states) || input.states.length === 0 || input.states.some((state) => !STATES.includes(state))) {
        throw invalid('States are open, claimed, needs_input, done, cancelled or failed.');
      }
      where.push(`${EFFECTIVE_STATE_SQL} IN (SELECT value FROM json_each(?))`);
      params.push(input.at, input.at, JSON.stringify(input.states));
    }
    if (input.ready === true) {
      // Open now, as the effective state says, and waiting on nothing: the view's `ready`.
      where.push(`${EFFECTIVE_STATE_SQL} = 'open'`, READY_SQL);
      params.push(input.at, input.at);
    }
    if (input.publicChannelOnly === true) where.push(PUBLIC_SQL);
    if (input.cursor !== undefined) {
      const cursor = parseCursor(input.cursor);
      where.push('(updated_at < ? OR (updated_at = ? AND id < ?))');
      params.push(cursor.updatedAt, cursor.updatedAt, cursor.id);
    }
    const filter = filterSql(input);
    where.push(...filter.where);
    params.push(...filter.params);
    const rows = this.db.all(
      `SELECT * FROM board_tasks WHERE ${where.join(' AND ')} ORDER BY updated_at DESC, id DESC LIMIT ?`,
      ...params,
      limit + 1,
    );
    const tasks = this.views(rows.slice(0, limit).map(taskFromRow), input.at);
    const last = tasks.at(-1);
    return {
      tasks,
      ...(rows.length > limit && last ? { nextCursor: `${last.updatedAt}:${last.id}` } : {}),
    };
  }

  /**
   * Oldest first, each with its `seq`: the newest, or with `afterSeq` the
   * first after it. A task outside the organization has none.
   */
  listMessages(organizationId: string, taskId: BoardTaskId, limit?: number, afterSeq?: number): BoardMessage[] {
    const most = boundedLimit(limit, MESSAGES_DEFAULT_LIMIT, MESSAGES_MAX_LIMIT);
    if (afterSeq !== undefined && (!Number.isSafeInteger(afterSeq) || afterSeq < 0)) throw invalid('afterSeq is a sequence number.');
    if (!this.findTask(organizationId, taskId)) return [];
    // A task's messages are only ever appended, so a message's place in write order never changes.
    const numbered = 'SELECT *, ROW_NUMBER() OVER (ORDER BY rowid) AS seq FROM board_messages WHERE task_id = ?';
    const rows = afterSeq === undefined
      ? this.db.all(`SELECT * FROM (${numbered}) ORDER BY seq DESC LIMIT ?`, taskId, most).reverse()
      : this.db.all(`SELECT * FROM (${numbered}) WHERE seq > ? ORDER BY seq ASC LIMIT ?`, taskId, afterSeq, most);
    return rows.map(messageFromRow);
  }

  listEvents(input: ListBoardEventsInput): BoardEvent[] {
    requireId(input.organizationId, 'organizationId');
    const afterSeq = input.afterSeq ?? 0;
    if (!Number.isSafeInteger(afterSeq) || afterSeq < 0) throw invalid('afterSeq is a sequence number.');
    const params: SqlParam[] = [input.organizationId, afterSeq, scopesParam(input.scopes)];
    let taskClause = '';
    if (input.taskId !== undefined) {
      requireId(input.taskId, 'taskId');
      taskClause = ' AND task_id = ?';
      params.push(input.taskId);
    }
    const rows = this.db.all(
      `SELECT * FROM board_events WHERE organization_id = ? AND seq > ? AND ${SCOPE_MATCH_SQL}${taskClause} ORDER BY seq ASC LIMIT ?`,
      ...params,
      boundedLimit(input.limit, EVENTS_DEFAULT_LIMIT, EVENTS_MAX_LIMIT),
    );
    return rows.map(eventFromRow);
  }

  /** When the next post the drain delivers is due. */
  nextOutboxDueAt(): number | undefined {
    const due = this.db.get(
      `SELECT MIN(next_attempt_at) AS due FROM board_outbox WHERE status = 'pending'`,
    )?.due;
    return typeof due === 'number' ? due : undefined;
  }

  /**
   * Card, ask and completion posts due by `at`, each with its task as it is
   * now. Oldest first, and a task's card before its other posts due at the
   * same time, so a card that opens a thread posts before the replies that
   * need it.
   */
  listDueOutbox(at: number, limit?: number): BoardOutboxDelivery[] {
    requireTime(at);
    const rows = this.db.all(
      `SELECT * FROM board_outbox WHERE status = 'pending' AND next_attempt_at <= ?
       ORDER BY next_attempt_at ASC, CASE kind WHEN 'card' THEN 0 ELSE 1 END ASC, rowid ASC LIMIT ?`,
      at,
      boundedLimit(limit, OUTBOX_DEFAULT_LIMIT, OUTBOX_MAX_LIMIT),
    ).map(outboxFromRow);
    const tasks = new Map<string, BoardTask>();
    for (const row of rows) {
      if (!tasks.has(row.taskId)) {
        const task = this.findTask(row.organizationId, row.taskId);
        if (task) tasks.set(task.id, task);
      }
    }
    const views = new Map(this.views([...tasks.values()], at).map((view) => [view.id, view]));
    return rows.flatMap((row) => {
      const task = views.get(row.taskId);
      if (!task) return [];
      const waiting = row.kind !== 'card' && !row.threadTs;
      return [waiting && this.cardClosed(row.taskId) ? { row, task, cardClosed: true as const } : { row, task }];
    });
  }

  /** Whether the task's card settled without posting: failed, or cancelled. A later write re-arms it. */
  private cardClosed(taskId: BoardTaskId): boolean {
    const status = this.db.get(`SELECT status FROM board_outbox WHERE task_id = ? AND kind = 'card'`, taskId)?.status;
    return status === 'failed' || status === 'cancelled';
  }

  /**
   * Slack took a delivery. The task's binding keeps the bot that first posted,
   * the card's message once it exists, and the thread a card opened, even
   * when a later write re-armed the row meanwhile: the next delivery then
   * edits that card instead of posting another. The row settles `delivered`
   * only while `revision` is still its arming. Returns 1 when it settled.
   */
  recordOutboxDelivery(input: RecordBoardOutboxDeliveryInput): number {
    requireId(input.outboxId, 'outboxId');
    requireRevision(input.revision);
    requireTime(input.at);
    requireSlackTs(input.postedMessageTs, 'postedMessageTs');
    if (input.speaker !== undefined) validSpeaker(input.speaker);
    return this.db.transaction(() => {
      const found = this.db.get('SELECT * FROM board_outbox WHERE id = ?', input.outboxId);
      if (!found) throw new BoardError('board_outbox_not_found', 'No board post has that ID.');
      const row = outboxFromRow(found);
      const stored = this.storedBinding(row.taskId);
      if (stored) {
        const card = row.kind === 'card' ? input.postedMessageTs : undefined;
        const threadTs = stored.threadTs || card || '';
        const cardMessageTs = stored.cardMessageTs ?? card;
        const speaker = stored.speaker ?? input.speaker;
        const binding: StoredBinding = {
          workspaceId: stored.workspaceId,
          channelId: stored.channelId,
          threadTs,
          ...(cardMessageTs ? { cardMessageTs } : {}),
          ...(speaker ? { speaker } : {}),
        };
        // Not a change to the task: updated_at, which writes compare and set on, stays.
        this.db.run('UPDATE board_tasks SET slack_binding_json = ? WHERE id = ?', JSON.stringify(binding), row.taskId);
        if (!stored.threadTs && threadTs) {
          // The card opened the thread: every post waiting on it goes there.
          this.db.run(`UPDATE board_outbox SET thread_ts = ? WHERE task_id = ? AND thread_ts = ''`, threadTs, row.taskId);
        }
      }
      if (row.kind === 'ask_post') this.keepAskMessage(row.taskId, askQuestionId(found), input.postedMessageTs);
      return this.db.run(
        `UPDATE board_outbox SET status = 'delivered', posted_message_ts = ?, attempts = attempts + 1,
           settled_at = ?, updated_at = ?
         WHERE id = ? AND revision = ? AND status = 'pending'`,
        input.postedMessageTs,
        input.at,
        input.at,
        input.outboxId,
        input.revision,
      ).changes;
    });
  }

  /**
   * Slack did not take a delivery: the row tries again at `nextAttemptAt`, or
   * settles `failed` when `terminal`, only while `revision` is still its
   * arming. A later write's re-arm already reset its attempts. Returns 1 when
   * the row took it.
   */
  recordOutboxRetry(input: RecordBoardOutboxRetryInput): number {
    requireId(input.outboxId, 'outboxId');
    requireRevision(input.revision);
    requireTime(input.at);
    requireTime(input.nextAttemptAt);
    if (typeof input.terminal !== 'boolean') throw invalid('terminal is true or false.');
    return this.db.run(
      `UPDATE board_outbox SET attempts = attempts + 1, next_attempt_at = ?, updated_at = ?,
         status = CASE WHEN ? = 1 THEN 'failed' ELSE status END,
         settled_at = CASE WHEN ? = 1 THEN ? ELSE settled_at END
       WHERE id = ? AND revision = ? AND status = 'pending'`,
      input.nextAttemptAt,
      input.at,
      input.terminal ? 1 : 0,
      input.terminal ? 1 : 0,
      input.at,
      input.outboxId,
      input.revision,
    ).changes;
  }

  // ── Mutations ───────────────────────────────────────────────────────────

  createTask(input: CreateBoardTaskInput): BoardMutationResult {
    const fields = validateCreate(input);
    const idempotencyKey = callerKey(input.actor, input.idempotencyKey);
    return this.db.transaction(() => {
      const existing = this.db.get(
        'SELECT * FROM board_tasks WHERE organization_id = ? AND idempotency_key = ?',
        input.organizationId,
        idempotencyKey,
      );
      if (existing) return { task: this.views([taskFromRow(existing)], input.at)[0]!, replayed: true };
      this.requireRoomFor(input.organizationId, input.scope);
      const missing = this.missingTasks(input.organizationId, fields.dependsOn);
      if (missing.length > 0) {
        throw new BoardError('board_dependency_invalid', 'A dependency is not a task in this organization.', {
          missing: missing.join(','),
        });
      }
      // Whoever sees a task sees every task it waits on: each is in the same place, whichever caller writes.
      const elsewhere = this.tasksOutside(input.scope, fields.dependsOn);
      if (elsewhere.length > 0) {
        throw new BoardError('board_dependency_invalid', 'A task waits only on tasks in its own Channel, or its owner\'s own tasks.', {
          elsewhere: elsewhere.join(','),
        });
      }
      const id = `bt_${randomUUID()}` as BoardTaskId;
      const scope = input.scope;
      this.db.run(
        `INSERT INTO board_tasks (
           id, organization_id, scope_kind, workspace_id, channel_id, owner_membership_id,
           source_visibility, mode, title, body, labels_json, assignee_kind, assignee_id,
           depends_on_json, slack_binding_json, state, idempotency_key, created_by_json,
           created_at, updated_at, last_activity_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?)`,
        id,
        input.organizationId,
        scope.kind,
        scope.kind === 'channel' ? scope.workspaceId : null,
        scope.kind === 'channel' ? scope.channelId : null,
        scope.kind === 'personal' ? scope.ownerMembershipId : null,
        input.sourceVisibility,
        input.mode ?? 'live',
        fields.title,
        fields.body ?? null,
        JSON.stringify(fields.labels),
        fields.assignee.kind,
        assigneeId(fields.assignee),
        JSON.stringify(fields.dependsOn),
        fields.binding ? JSON.stringify(fields.binding) : null,
        idempotencyKey,
        JSON.stringify(input.actor),
        input.at,
        input.at,
        input.at,
      );
      const task = this.requireTask(input.organizationId, id);
      this.appendEvent(task, 'task.created', input.actor, 'Task created', input.at);
      this.armCard(task, input.at);
      return { task: this.views([task], input.at)[0]!, replayed: false };
    });
  }

  claimTask(input: ClaimBoardTaskInput): BoardMutationResult {
    return this.mutate(input, () => claimStep(input.actor, leaseMs(input.leaseSeconds)));
  }

  /**
   * Claims the oldest ready task in `scopes` that matches the filter, in one
   * transaction, or nothing when none is. Only a personal task or one created
   * in a public Channel, and without an assignee filter only an unassigned
   * task or the actor's own. The key's earlier claim answers a retry by that
   * task's own replay rule, whatever is ready now.
   */
  claimNextTask(input: ClaimNextBoardTaskInput): BoardMutationResult | undefined {
    validateMutationBase(input);
    const lease = leaseMs(input.leaseSeconds);
    const scopes = scopesParam(input.scopes);
    const filter = filterSql(input);
    if (input.assignee === undefined) {
      const own = ownAssignee(input.actor);
      filter.where.push(`(assignee_kind = 'unassigned'${own ? ' OR (assignee_kind = ? AND assignee_id = ?)' : ''})`);
      if (own) filter.params.push(own.kind, assigneeId(own));
    }
    const idempotencyKey = callerKey(input.actor, input.idempotencyKey);
    return this.db.transaction(() => {
      // One probe of the messages' idempotency index: the key is the caller's own, so it names one claim at most.
      // CROSS JOIN keeps SQLite on that order; it would otherwise walk the organization's tasks.
      const earlier = this.db.get(
        `SELECT m.task_id AS id FROM board_messages AS m
         CROSS JOIN board_tasks AS t ON t.id = m.task_id
         WHERE m.idempotency_key = ? AND t.organization_id = ? LIMIT 1`,
        idempotencyKey,
        input.organizationId,
      );
      // A task at its message cap takes no claim, so it never stands in front of younger ready tasks.
      const next = earlier ?? this.db.get(
        `SELECT id FROM board_tasks
         WHERE organization_id = ? AND ${SCOPE_MATCH_SQL} AND ${PUBLIC_SQL} AND ${CLAIMABLE_SQL} AND ${READY_SQL}${filter.where.map((clause) => ` AND ${clause}`).join('')}
           AND (SELECT COUNT(*) FROM board_messages AS m WHERE m.task_id = board_tasks.id) < ?
         ORDER BY created_at ASC, rowid ASC LIMIT 1`,
        input.organizationId,
        scopes,
        input.at,
        input.at,
        ...filter.params,
        this.limits.messagesPerTask,
      );
      if (!next) return undefined;
      return this.mutateIn({ ...input, taskId: String(next.id) as BoardTaskId }, () => claimStep(input.actor, lease));
    });
  }

  updateTask(input: UpdateBoardTaskInput): BoardMutationResult {
    const text = optionalText(input.text, 'text', MAX_TEXT);
    const data = optionalData(input.data);
    return this.mutate(input, () => withData(data, updateStep(input, text)));
  }

  askTask(input: AskBoardTaskInput): BoardMutationResult {
    const question = requireText(input.question, 'question', MAX_TEXT);
    return this.mutate(input, () => {
      const questionId = `bq_${randomUUID()}`;
      return {
        kind: 'question',
        transition: {
          kind: 'ask',
          actor: input.actor,
          question: { id: questionId, text: question, askedBy: input.actor, askedAt: input.at },
        },
        text: question,
        data: { questionId },
        event: 'task.asked',
        summary: 'Question asked',
        card: true,
        outbox: { kind: 'ask_post', key: `ask:${questionId}`, payload: { questionId, text: question } },
      };
    });
  }

  answerTask(input: AnswerBoardTaskInput): BoardMutationResult {
    const answer = requireText(input.answer, 'answer', MAX_TEXT);
    requireId(input.questionId, 'questionId');
    return this.mutate(input, () => ({
      kind: 'answer',
      transition: { kind: 'answer', questionId: input.questionId, leaseMs: leaseMs(input.leaseSeconds) },
      text: answer,
      data: { questionId: input.questionId },
      event: 'task.answered',
      summary: 'Question answered',
      card: true,
    }));
  }

  completeTask(input: CompleteBoardTaskInput): BoardMutationResult {
    const outcome = optionalText(input.outcome, 'outcome', MAX_BODY);
    const data = optionalData(input.data);
    return this.mutate(input, () => withData(data, {
      kind: 'outcome',
      transition: { kind: 'complete', actor: input.actor, ...(outcome === undefined ? {} : { outcome }) },
      ...(outcome === undefined ? {} : { text: outcome }),
      event: 'task.completed',
      summary: 'Task completed',
      card: true,
      outbox: { kind: 'complete_post', key: 'complete', payload: outcome === undefined ? {} : { outcome } },
    }));
  }

  /**
   * An ask the outbox could not post, after its last try: the row settles
   * `failed` and a task still waiting on that question goes back to its
   * holder with a fresh lease, with a system message saying why. Safe to
   * repeat, and a no-op on a row already cancelled.
   */
  failAskPost(input: FailBoardAskPostInput): BoardMutationResult {
    requireId(input.outboxId, 'outboxId');
    requireTime(input.at);
    if (!FAILURE_CODE.test(input.failureCode)) throw invalid('failureCode is a lowercase code.');
    return this.db.transaction(() => {
      const row = this.db.get('SELECT * FROM board_outbox WHERE id = ?', input.outboxId);
      if (!row || row.kind !== 'ask_post') {
        throw new BoardError('board_outbox_not_found', 'No ask post has that ID.');
      }
      const task = this.requireTask(String(row.organization_id), String(row.task_id) as BoardTaskId);
      if (row.status === 'failed' || row.status === 'cancelled') return { task: this.views([task], input.at)[0]!, replayed: true };
      if (row.status !== 'pending') {
        throw new BoardError('board_state_error', 'The ask post already settled.', { status: String(row.status) });
      }
      this.db.run(
        `UPDATE board_outbox SET status = 'failed', settled_at = ?, updated_at = ? WHERE id = ? AND status = 'pending'`,
        input.at,
        input.at,
        input.outboxId,
      );
      if (this.returnUnpostedAsk(task, askQuestionId(row), input.failureCode, ASK_FAILED_TEXT, input.at)) {
        this.armCard(task, input.at);
      }
      return { task: this.view(task.organizationId, task.id, input.at), replayed: false };
    });
  }

  // ── Restore and retention ──────────────────────────────────────────────

  /**
   * Close every undelivered Slack post unsent: what a restore runs before it
   * resumes. A task left waiting on a question that never reached Slack goes
   * back to its holder, as a failed ask post does. Safe to repeat.
   */
  cancelPendingOutbox(at: number): number {
    requireTime(at);
    return this.db.transaction(() => {
      const asks = this.db.all(
        `SELECT organization_id, task_id, idempotency_key FROM board_outbox WHERE status = 'pending' AND kind = 'ask_post'`,
      );
      const cancelled = this.db.run(
        `UPDATE board_outbox SET status = 'cancelled', settled_at = ?, updated_at = ? WHERE status = 'pending'`,
        at,
        at,
      ).changes;
      for (const ask of asks) {
        const task = this.findTask(String(ask.organization_id), String(ask.task_id) as BoardTaskId);
        // No card is armed: the restore just closed every pending post.
        if (task) this.returnUnpostedAsk(task, askQuestionId(ask), 'restore_cancelled', ASK_CANCELLED_TEXT, at);
      }
      return cancelled;
    });
  }

  /**
   * After `retentionDays` without activity, a task keeps its title and
   * lifecycle but loses its body, outcome, reason, progress, question text,
   * labels and idempotency keys, its messages' text, data and idempotency
   * keys, and its outbox payloads. A purged create key is free again, so a
   * late retry creates a new task. Events older than the window are deleted.
   * Bounded per call; a task active again later is purged again.
   */
  purgeExpiredBodies(at: number, retentionDays: number = this.retentionDays): BoardPurgeResult {
    requireTime(at);
    const cutoff = at - retentionDaysOf(retentionDays) * DAY_MS;
    return this.db.transaction(() => {
      // A task's every write clears body_purged_at, so the unpurged are exactly the NULLs.
      const ids = this.db.all(
        `SELECT id FROM board_tasks
         WHERE body_purged_at IS NULL AND last_activity_at <= ?
         ORDER BY last_activity_at ASC LIMIT ?`,
        cutoff,
        PURGE_TASK_BATCH,
      ).map((row) => String(row.id));
      for (const chunk of chunks(ids)) {
        const marks = chunk.map(() => '?').join(', ');
        this.db.run(
          `UPDATE board_tasks SET body = NULL, outcome = NULL, reason = NULL, progress_json = NULL,
             question_json = CASE WHEN question_json IS NULL THEN NULL ELSE json_set(question_json, '$.text', '') END,
             labels_json = '{}', idempotency_key = NULL, body_purged_at = ?
           WHERE id IN (${marks})`,
          at,
          ...chunk,
        );
        this.db.run(
          `UPDATE board_messages SET text = NULL, data_json = NULL, idempotency_key = NULL WHERE task_id IN (${marks})`,
          ...chunk,
        );
        this.db.run(`UPDATE board_outbox SET payload_json = NULL WHERE task_id IN (${marks})`, ...chunk);
      }
      const eventsPruned = this.db.run(
        `DELETE FROM board_events WHERE seq IN (
           SELECT seq FROM board_events WHERE created_at <= ? ORDER BY created_at ASC LIMIT ?
         )`,
        cutoff,
        PRUNE_EVENT_BATCH,
      ).changes;
      return { tasksPurged: ids.length, eventsPruned };
    });
  }

  // ── Internals ──────────────────────────────────────────────────────────

  private mutate(input: TaskMutationInput, plan: () => MutationStep): BoardMutationResult {
    validateMutationBase(input);
    requireId(input.taskId, 'taskId');
    return this.db.transaction(() => this.mutateIn(input, plan));
  }

  /** One task mutation, inside the caller's transaction, on input already validated. */
  private mutateIn(input: TaskMutationInput, plan: () => MutationStep): BoardMutationResult {
    const idempotencyKey = callerKey(input.actor, input.idempotencyKey);
    const task = this.requireTask(input.organizationId, input.taskId);
    const replay = this.db.get(
      'SELECT kind FROM board_messages WHERE task_id = ? AND idempotency_key = ?',
      task.id,
      idempotencyKey,
    );
    const step = plan();
    if (replay) {
      if (replay.kind !== step.kind) throw idempotencyConflict();
      // A claim replays only while it still holds: a caller never reads a hold it lost, or a closed task, as its own.
      if (step.kind === 'claim' && isTerminal(task.lifecycle.state)) {
        throw new BoardError('board_task_closed', 'The task is already closed.', { state: task.lifecycle.state });
      }
      if (step.kind === 'claim' && !holds(task.lifecycle, input.actor, input.at)) {
        throw new BoardError('board_task_not_held', 'That claim no longer holds the task. Claim it again with a new key.');
      }
      return { task: this.views([task], input.at)[0]!, replayed: true };
    }
    if (step.transition.kind === 'claim') this.requireReady(task);
    if (MESSAGE_CAPPED.has(step.transition.kind)) this.requireMessageRoom(task.id);
    const next = applyTransition(task.lifecycle, step.transition, input.at);
    this.writeLifecycle(task, next.lifecycle, input.at, step.transition.kind === 'claim');
    if (task.lifecycle.state === 'needs_input' && next.lifecycle.state !== 'needs_input') {
      this.cancelPendingAsks(task.id, input.at);
    }
    if (next.superseded) {
      this.appendEvent(task, 'task.released', SYSTEM_ACTOR, 'Hold lapsed', input.at, {
        reason: next.superseded.reason,
        holder: actorPrincipal(next.superseded.holder),
      });
    }
    this.appendMessage(task.id, input.actor, step.kind, step.text ?? null, step.data ?? null, idempotencyKey, input.at);
    this.appendEvent(task, step.event, input.actor, step.summary, input.at, step.detail);
    if (step.card) this.armCard(task, input.at);
    if (step.outbox) this.enqueueOutbox(task, step.outbox.kind, step.outbox.key, step.outbox.payload, input.at);
    return { task: this.view(task.organizationId, task.id, input.at), replayed: false };
  }

  /**
   * Compare-and-set on the row the transaction read. A claim also accepts a
   * lapsed hold, as its own guard spells out.
   */
  private writeLifecycle(task: BoardTask, next: BoardTaskLifecycle, at: number, claim: boolean): void {
    const guard = claim ? CLAIMABLE_SQL : 'state = ? AND updated_at = ?';
    const guardParams: SqlParam[] = claim ? [at, at] : [task.lifecycle.state, task.updatedAt];
    const columns = lifecycleColumns(next);
    const changes = this.db.run(
      `UPDATE board_tasks SET
         state = ?, claimed_by_json = ?, claimed_at = ?, lease_expires_at = ?, input_expires_at = ?,
         progress_json = ?, question_json = ?, closed_by_json = ?, closed_at = ?, outcome = ?, reason = ?,
         updated_at = ?, last_activity_at = ?, body_purged_at = NULL
       WHERE id = ? AND ${guard}`,
      next.state,
      columns.claimedBy,
      columns.claimedAt,
      columns.leaseExpiresAt,
      columns.inputExpiresAt,
      columns.progress,
      columns.question,
      columns.closedBy,
      columns.closedAt,
      columns.outcome,
      columns.reason,
      at,
      at,
      task.id,
      ...guardParams,
    ).changes;
    if (changes !== 1) {
      throw claim
        ? new BoardError('board_task_held', 'The task is already held.')
        : new BoardError('board_state_error', 'The task changed while it was being updated.');
    }
  }

  /**
   * A task waiting on `questionId` whose question never reached Slack goes
   * back to its holder with a fresh lease and a system message. Whether it
   * went back.
   */
  private returnUnpostedAsk(task: BoardTask, questionId: string, failureCode: string, text: string, at: number): boolean {
    const lifecycle = task.lifecycle;
    if (
      lifecycle.state !== 'needs_input' ||
      lifecycle.question.id !== questionId ||
      lifecycle.question.askMessageTs !== undefined ||
      effectiveState(lifecycle, at) !== 'needs_input'
    ) {
      return false;
    }
    const next = applyTransition(lifecycle, { kind: 'ask_failed', questionId, leaseMs: leaseMs(undefined) }, at);
    this.writeLifecycle(task, next.lifecycle, at, false);
    this.appendMessage(task.id, SYSTEM_ACTOR, 'system', text, { questionId, failureCode }, null, at);
    this.appendEvent(task, 'task.ask_failed', SYSTEM_ACTOR, 'Question could not be posted', at, { questionId, failureCode });
    return true;
  }

  /**
   * The question a task still waits on keeps the message that asks it, so an
   * Answer click is checked against that message. Like the binding, not a
   * change to the task: updated_at stays.
   */
  private keepAskMessage(taskId: BoardTaskId, questionId: string, askMessageTs: string): void {
    const found = this.db.get(`SELECT question_json AS question FROM board_tasks WHERE id = ? AND state = 'needs_input'`, taskId)?.question;
    if (typeof found !== 'string') return;
    const question = parseJson<BoardQuestion>(found);
    if (question.id !== questionId || question.askMessageTs !== undefined) return;
    this.db.run(
      `UPDATE board_tasks SET question_json = ? WHERE id = ? AND state = 'needs_input'`,
      JSON.stringify({ ...question, askMessageTs }),
      taskId,
    );
  }

  /** A task that stops waiting on its question never posts it. */
  private cancelPendingAsks(taskId: BoardTaskId, at: number): void {
    this.db.run(
      `UPDATE board_outbox SET status = 'cancelled', settled_at = ?, updated_at = ?
       WHERE task_id = ? AND kind = 'ask_post' AND status = 'pending'`,
      at,
      at,
      taskId,
    );
  }

  /** A new task fits under the organization's and its scope's caps on open tasks. */
  private requireRoomFor(organizationId: string, scope: BoardScope): void {
    const open = `state IN ('open', 'claimed', 'needs_input')`;
    const inOrganization = Number(this.db.get(
      `SELECT COUNT(*) AS count FROM board_tasks WHERE organization_id = ? AND ${open}`,
      organizationId,
    )?.count ?? 0);
    if (inOrganization >= this.limits.openTasksPerOrganization) {
      throw limitExceeded(`The workspace already has ${this.limits.openTasksPerOrganization} open tasks. Complete or cancel some first.`);
    }
    const inScope = Number((scope.kind === 'channel'
      ? this.db.get(
        `SELECT COUNT(*) AS count FROM board_tasks
         WHERE organization_id = ? AND scope_kind = 'channel' AND channel_id = ? AND workspace_id = ? AND ${open}`,
        organizationId,
        scope.channelId,
        scope.workspaceId,
      )
      : this.db.get(
        `SELECT COUNT(*) AS count FROM board_tasks
         WHERE organization_id = ? AND scope_kind = 'personal' AND owner_membership_id = ? AND ${open}`,
        organizationId,
        scope.ownerMembershipId,
      ))?.count ?? 0);
    if (inScope >= this.limits.openTasksPerScope) {
      const where = scope.kind === 'channel' ? 'That Channel' : 'Your own board';
      throw limitExceeded(`${where} already has ${this.limits.openTasksPerScope} open tasks. Complete or cancel some first.`);
    }
  }

  /** A caller's write that adds work fits under the task's cap on messages; the store's own system messages always fit. */
  private requireMessageRoom(taskId: BoardTaskId): void {
    const count = Number(this.db.get('SELECT COUNT(*) AS count FROM board_messages WHERE task_id = ?', taskId)?.count ?? 0);
    if (count >= this.limits.messagesPerTask) {
      throw limitExceeded(
        `The task already has ${this.limits.messagesPerTask} messages. Complete it, or create a new task to go on.`,
        { limit: 'messages' },
      );
    }
  }

  private requireReady(task: BoardTask): void {
    const states = this.statesOf(task.dependsOn);
    const blocked = blockedBy(task.dependsOn, (id) => states.get(id));
    if (blocked.length > 0) {
      throw new BoardError('board_task_blocked', 'The task waits on tasks that are not done.', {
        blockedBy: blocked.join(','),
      });
    }
  }

  private appendMessage(
    taskId: BoardTaskId,
    author: BoardActor,
    kind: BoardMessageKind,
    text: string | null,
    data: Record<string, unknown> | null,
    idempotencyKey: string | null,
    at: number,
  ): void {
    this.db.run(
      `INSERT INTO board_messages (id, task_id, author_json, kind, text, data_json, idempotency_key, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      `bm_${randomUUID()}`,
      taskId,
      JSON.stringify(author),
      kind,
      text,
      data ? JSON.stringify(data) : null,
      idempotencyKey,
      at,
    );
  }

  private appendEvent(
    task: BoardTask,
    type: BoardEventType,
    actor: BoardActor,
    summary: string,
    at: number,
    detail?: Record<string, unknown>,
  ): void {
    this.db.run(
      `INSERT INTO board_events (
         organization_id, type, task_id, scope_kind, workspace_id, channel_id, owner_membership_id,
         actor_json, summary, detail_json, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      task.organizationId,
      type,
      task.id,
      task.scope.kind,
      task.scope.kind === 'channel' ? task.scope.workspaceId : null,
      task.scope.kind === 'channel' ? task.scope.channelId : null,
      task.scope.kind === 'personal' ? task.scope.ownerMembershipId : null,
      JSON.stringify(actor),
      summary,
      detail ? JSON.stringify(detail) : null,
      at,
    );
  }

  /**
   * One converging card row per bound task. Delivery renders the task as it
   * is then, so a mutation re-arms the same row (a new revision) and a card
   * update can never overtake a card post still retrying.
   */
  private armCard(task: BoardTask, at: number): void {
    const binding = this.postTarget(task);
    if (!binding) return;
    this.db.run(
      `INSERT INTO board_outbox (
         id, organization_id, task_id, kind, idempotency_key, payload_json, status, revision, attempts,
         next_attempt_at, workspace_id, channel_id, thread_ts, created_at, updated_at
       ) VALUES (?, ?, ?, 'card', 'card', NULL, 'pending', 1, 0, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (task_id, idempotency_key) DO UPDATE SET
         status = 'pending', revision = revision + 1, attempts = 0,
         next_attempt_at = excluded.next_attempt_at, updated_at = excluded.updated_at, settled_at = NULL`,
      `bo_${randomUUID()}`,
      task.organizationId,
      task.id,
      at,
      binding.workspaceId,
      binding.channelId,
      binding.threadTs,
      at,
      at,
    );
  }

  /** A one-shot post under a host-derived key; a repeat of the key adds nothing. */
  private enqueueOutbox(
    task: BoardTask,
    kind: BoardOutboxKind,
    key: string,
    payload: Record<string, unknown>,
    at: number,
  ): void {
    const binding = this.postTarget(task);
    if (!binding) return;
    this.db.run(
      `INSERT INTO board_outbox (
         id, organization_id, task_id, kind, idempotency_key, payload_json, status, revision, attempts,
         next_attempt_at, workspace_id, channel_id, thread_ts, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, 'pending', 1, 0, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (task_id, idempotency_key) DO NOTHING`,
      `bo_${randomUUID()}` as BoardOutboxId,
      task.organizationId,
      task.id,
      kind,
      key,
      JSON.stringify(payload),
      at,
      binding.workspaceId,
      binding.channelId,
      binding.threadTs,
      at,
      at,
    );
  }

  /**
   * Where a task's posts go: its thread, or for a card still to open one its
   * Channel, with an empty `threadTs` until Slack posts the card.
   */
  private postTarget(task: BoardTask): StoredBinding | undefined {
    if (task.slackBinding) return task.slackBinding;
    return task.scope.kind === 'channel' ? this.storedBinding(task.id) : undefined;
  }

  /** The binding as stored, with a thread still to open read as an empty `threadTs`. */
  private storedBinding(taskId: BoardTaskId): StoredBinding | undefined {
    const json = this.db.get('SELECT slack_binding_json AS binding FROM board_tasks WHERE id = ?', taskId)?.binding;
    if (typeof json !== 'string') return undefined;
    const binding = parseJson<Partial<BoardSlackBinding>>(json);
    return { ...binding, threadTs: binding.threadTs ?? '' } as StoredBinding;
  }

  /** Dependencies that are not in `scope`: another Channel's tasks, or another person's own. */
  private tasksOutside(scope: BoardScope, ids: readonly BoardTaskId[]): BoardTaskId[] {
    const outside: BoardTaskId[] = [];
    for (const chunk of chunks(ids)) {
      for (const row of this.db.all(
        `SELECT id, scope_kind, workspace_id, channel_id, owner_membership_id FROM board_tasks
         WHERE id IN (${chunk.map(() => '?').join(', ')})`,
        ...chunk,
      )) {
        const same = scope.kind === 'channel'
          ? row.scope_kind === 'channel' && row.workspace_id === scope.workspaceId && row.channel_id === scope.channelId
          : row.scope_kind === 'personal' && row.owner_membership_id === scope.ownerMembershipId;
        if (!same) outside.push(String(row.id) as BoardTaskId);
      }
    }
    return outside;
  }

  private findTask(organizationId: string, taskId: BoardTaskId): BoardTask | undefined {
    const row = this.db.get('SELECT * FROM board_tasks WHERE id = ? AND organization_id = ?', taskId, organizationId);
    return row ? taskFromRow(row) : undefined;
  }

  private requireTask(organizationId: string, taskId: BoardTaskId): BoardTask {
    const task = this.findTask(organizationId, taskId);
    if (!task) throw new BoardError('board_task_not_found', 'No task has that ID.');
    return task;
  }

  private view(organizationId: string, taskId: BoardTaskId, at: number): BoardTaskView {
    return this.views([this.requireTask(organizationId, taskId)], at)[0]!;
  }

  private views(tasks: readonly BoardTask[], at: number): BoardTaskView[] {
    const states = this.statesOf([...new Set(tasks.flatMap((task) => task.dependsOn))]);
    const counts = new Map<string, number>();
    for (const chunk of chunks(tasks.map((task) => task.id))) {
      for (const row of this.db.all(
        `SELECT task_id, COUNT(*) AS count FROM board_messages WHERE task_id IN (${chunk.map(() => '?').join(', ')}) GROUP BY task_id`,
        ...chunk,
      )) {
        counts.set(String(row.task_id), Number(row.count));
      }
    }
    return tasks.map((task) => {
      const state = effectiveState(task.lifecycle, at);
      const blocked = blockedBy(task.dependsOn, (id) => states.get(id));
      return {
        ...task,
        effectiveState: state,
        ready: state === 'open' && blocked.length === 0,
        blockedBy: blocked,
        messageCount: counts.get(task.id) ?? 0,
      };
    });
  }

  private statesOf(ids: readonly BoardTaskId[]): Map<BoardTaskId, BoardTaskState> {
    const states = new Map<BoardTaskId, BoardTaskState>();
    for (const chunk of chunks(ids)) {
      for (const row of this.db.all(
        `SELECT id, state FROM board_tasks WHERE id IN (${chunk.map(() => '?').join(', ')})`,
        ...chunk,
      )) {
        states.set(String(row.id) as BoardTaskId, String(row.state) as BoardTaskState);
      }
    }
    return states;
  }

  private missingTasks(organizationId: string, ids: readonly BoardTaskId[]): BoardTaskId[] {
    const found = new Set<string>();
    for (const chunk of chunks(ids)) {
      for (const row of this.db.all(
        `SELECT id FROM board_tasks WHERE organization_id = ? AND id IN (${chunk.map(() => '?').join(', ')})`,
        organizationId,
        ...chunk,
      )) {
        found.add(String(row.id));
      }
    }
    return ids.filter((id) => !found.has(id));
  }
}

export interface SqliteBoardStore extends BoardStore {
  close(): void;
}

export class SqliteBoardStore {
  constructor(path: string = resolveStateDbPath(), options: BoardStoreOptions = {}) {
    const db = openStateDb(path);
    // The Proxy facade drops the `implements` check; this typed binding keeps it.
    const _conforms: BoardStore = promisify(new BoardStoreLogic(db, options), {
      close: () => db.close(),
    });
    return _conforms as unknown as SqliteBoardStore;
  }
}

// ── Rows ──────────────────────────────────────────────────────────────────

const EFFECTIVE_STATE_SQL = `(CASE
  WHEN state = 'claimed' AND lease_expires_at <= ? THEN 'open'
  WHEN state = 'needs_input' AND input_expires_at <= ? THEN 'open'
  ELSE state END)`;

/**
 * A row in any of the scopes one JSON parameter names, so a list binds the
 * same few parameters however many scopes it asks for (Durable Object
 * SQLite binds at most 100).
 */
const SCOPE_MATCH_SQL = `EXISTS (SELECT 1 FROM json_each(?) AS s WHERE
  (scope_kind = 'channel' AND json_extract(s.value, '$.kind') = 'channel'
    AND workspace_id = json_extract(s.value, '$.workspaceId') AND channel_id = json_extract(s.value, '$.channelId'))
  OR (scope_kind = 'personal' AND json_extract(s.value, '$.kind') = 'personal'
    AND owner_membership_id = json_extract(s.value, '$.ownerMembershipId')))`;

/** What a member may ever see: a personal task, or one created in a public Channel. */
const PUBLIC_SQL = `(scope_kind = 'personal' OR source_visibility = 'public')`;

/** Free to claim at the two bound times: open, or held by a hold that lapsed. */
const CLAIMABLE_SQL = `(state = 'open' OR (state = 'claimed' AND lease_expires_at <= ?) OR (state = 'needs_input' AND input_expires_at <= ?))`;

/** Every dependency is done; a missing one blocks, as blockedBy says. */
const READY_SQL = `NOT EXISTS (SELECT 1 FROM json_each(board_tasks.depends_on_json) AS d
  WHERE NOT EXISTS (SELECT 1 FROM board_tasks AS dep WHERE dep.id = d.value AND dep.state = 'done'))`;

/** Every label one JSON parameter names, with its value. */
const LABELS_MATCH_SQL = `NOT EXISTS (SELECT 1 FROM json_each(?) AS want WHERE NOT EXISTS (
  SELECT 1 FROM json_each(board_tasks.labels_json) AS have WHERE have.key = want.key AND have.value = want.value))`;

/** A filter's clauses: two parameters for an assignee, one for any number of labels. */
function filterSql(filter: BoardTaskFilter): { where: string[]; params: SqlParam[] } {
  const where: string[] = [];
  const params: SqlParam[] = [];
  if (filter.assignee !== undefined) {
    const assignee = validAssignee(filter.assignee);
    where.push('assignee_kind = ? AND assignee_id IS ?');
    params.push(assignee.kind, assigneeId(assignee));
  }
  const labels = filter.labels === undefined ? [] : validLabels(filter.labels);
  if (labels.length > 0) {
    where.push(LABELS_MATCH_SQL);
    params.push(JSON.stringify(Object.fromEntries(labels)));
  }
  return { where, params };
}

function updateStep(input: UpdateBoardTaskInput, text: string | undefined): MutationStep {
  switch (input.action) {
    case 'progress': {
      if (text === undefined) throw invalid('Progress needs text.');
      const percent = input.percent;
      if (percent !== undefined && (!Number.isInteger(percent) || percent < 0 || percent > 100)) {
        throw invalid('percent is a whole number from 0 to 100.');
      }
      return {
        kind: 'progress',
        transition: {
          kind: 'progress',
          actor: input.actor,
          progress: { text, ...(percent === undefined ? {} : { percent }), at: input.at },
        },
        text,
        ...(percent === undefined ? {} : { data: { percent } }),
        event: 'task.progress',
        summary: 'Progress updated',
        card: false,
      };
    }
    case 'note':
      if (text === undefined) throw invalid('A note needs text.');
      return { kind: 'note', transition: { kind: 'note', actor: input.actor }, text, event: 'task.note', summary: 'Note added', card: false };
    case 'release':
      return {
        kind: 'release',
        transition: { kind: 'release', actor: input.actor, override: input.override === true },
        ...(text === undefined ? {} : { text }),
        event: 'task.released',
        summary: 'Task released',
        ...(input.override === true ? { detail: { override: true } } : {}),
        card: true,
      };
    case 'cancel':
    case 'fail':
      return {
        kind: input.action,
        transition: {
          kind: input.action,
          actor: input.actor,
          ...(text === undefined ? {} : { reason: text }),
          override: input.override === true,
        },
        ...(text === undefined ? {} : { text }),
        event: input.action === 'cancel' ? 'task.cancelled' : 'task.failed',
        summary: input.action === 'cancel' ? 'Task cancelled' : 'Task failed',
        ...(input.override === true ? { detail: { override: true } } : {}),
        card: true,
      };
    default:
      throw invalid('The action is progress, note, release, cancel or fail.');
  }
}

/** The assignee that names the actor itself: a member's membership or an Agent. */
function ownAssignee(actor: BoardActor): BoardAssignee | undefined {
  switch (actor.kind) {
    case 'member':
    case 'external_client':
      return { kind: 'member', membershipId: actor.membershipId };
    case 'agent':
      return { kind: 'agent', agentId: actor.agentId };
    case 'system':
      return undefined;
  }
}

function claimStep(actor: BoardActor, lease: number): MutationStep {
  return { kind: 'claim', transition: { kind: 'claim', actor, leaseMs: lease }, event: 'task.claimed', summary: 'Task claimed', card: true };
}

/** A step whose timeline message also keeps the caller's data, beside the store's own. */
function withData(data: Record<string, unknown> | undefined, step: MutationStep): MutationStep {
  return data === undefined ? step : { ...step, data: { ...data, ...step.data } };
}

function scopesParam(scopes: readonly BoardScopeFilter[]): string {
  if (!Array.isArray(scopes) || scopes.length === 0 || scopes.length > MAX_SCOPES) {
    throw invalid(`List names 1 to ${MAX_SCOPES} scopes.`);
  }
  return JSON.stringify(scopes.map((scope): BoardScopeFilter => {
    if (scope?.kind === 'channel') {
      requireId(scope.workspaceId, 'workspaceId');
      requireId(scope.channelId, 'channelId');
      return { kind: 'channel', workspaceId: scope.workspaceId, channelId: scope.channelId };
    }
    if (scope?.kind === 'personal') {
      requireId(scope.ownerMembershipId, 'ownerMembershipId');
      return { kind: 'personal', ownerMembershipId: scope.ownerMembershipId };
    }
    throw invalid('A scope is a channel or personal.');
  }));
}

/**
 * A caller's idempotency key as stored: qualified by its principal, length
 * first, so two callers never share a key and none can probe another's.
 */
function callerKey(actor: BoardActor, key: string): string {
  const principal = actorPrincipal(actor);
  return `${principal.length}:${principal}:${key}`;
}

function holds(lifecycle: BoardTaskLifecycle, actor: BoardActor, at: number): boolean {
  return (lifecycle.state === 'claimed' || lifecycle.state === 'needs_input') &&
    effectiveState(lifecycle, at) === lifecycle.state &&
    sameActor(lifecycle.claimedBy, actor);
}

function askQuestionId(row: Record<string, unknown>): string {
  return String(row.idempotency_key).slice('ask:'.length);
}

function scopeFromRow(row: Record<string, unknown>): BoardScope {
  return row.scope_kind === 'channel'
    ? { kind: 'channel', workspaceId: String(row.workspace_id), channelId: String(row.channel_id) }
    : { kind: 'personal', organizationId: String(row.organization_id), ownerMembershipId: String(row.owner_membership_id) };
}

function taskFromRow(row: Record<string, unknown>): BoardTask {
  const organizationId = String(row.organization_id);
  const scope = scopeFromRow(row);
  const body = optionalString(row.body);
  const stored = row.slack_binding_json === null ? undefined : parseJson<Partial<BoardSlackBinding>>(row.slack_binding_json);
  // A card still to open its thread has no thread to show yet.
  const binding = stored?.threadTs ? stored as BoardSlackBinding : undefined;
  return {
    id: String(row.id) as BoardTaskId,
    organizationId,
    scope,
    sourceVisibility: String(row.source_visibility) as BoardSourceVisibility,
    mode: String(row.mode) as BoardTaskMode,
    title: String(row.title),
    ...(body === undefined ? {} : { body }),
    labels: parseJson<Record<string, string>>(row.labels_json),
    assignee: assigneeFromRow(row),
    dependsOn: parseJson<BoardTaskId[]>(row.depends_on_json),
    ...(binding ? { slackBinding: binding } : {}),
    createdBy: parseJson<BoardActor>(row.created_by_json),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    lastActivityAt: Number(row.last_activity_at),
    bodyPurgedAt: row.body_purged_at === null ? null : Number(row.body_purged_at),
    lifecycle: lifecycleFromRow(row),
  };
}

function lifecycleFromRow(row: Record<string, unknown>): BoardTaskLifecycle {
  const state = String(row.state) as BoardTaskState;
  const progress = row.progress_json === null ? undefined : parseJson<NonNullable<Extract<BoardTaskLifecycle, { state: 'claimed' }>['progress']>>(row.progress_json);
  const outcome = optionalString(row.outcome);
  const reason = optionalString(row.reason);
  switch (state) {
    case 'open':
      return { state };
    case 'claimed':
      return {
        state,
        claimedBy: parseJson<BoardActor>(row.claimed_by_json),
        claimedAt: Number(row.claimed_at),
        leaseExpiresAt: Number(row.lease_expires_at),
        ...(progress ? { progress } : {}),
      };
    case 'needs_input':
      return {
        state,
        claimedBy: parseJson<BoardActor>(row.claimed_by_json),
        claimedAt: Number(row.claimed_at),
        expiresAt: Number(row.input_expires_at),
        ...(progress ? { progress } : {}),
        question: parseJson(row.question_json),
      };
    case 'done':
      return {
        state,
        completedBy: parseJson<BoardActor>(row.closed_by_json),
        completedAt: Number(row.closed_at),
        ...(outcome === undefined ? {} : { outcome }),
      };
    case 'cancelled':
    case 'failed':
      return {
        state,
        closedBy: parseJson<BoardActor>(row.closed_by_json),
        closedAt: Number(row.closed_at),
        ...(reason === undefined ? {} : { reason }),
      };
    default:
      throw new BoardError('board_state_error', 'A stored task has an unknown state.', { state });
  }
}

function lifecycleColumns(lifecycle: BoardTaskLifecycle) {
  const columns = {
    claimedBy: null as string | null,
    claimedAt: null as number | null,
    leaseExpiresAt: null as number | null,
    inputExpiresAt: null as number | null,
    progress: null as string | null,
    question: null as string | null,
    closedBy: null as string | null,
    closedAt: null as number | null,
    outcome: null as string | null,
    reason: null as string | null,
  };
  switch (lifecycle.state) {
    case 'open':
      return columns;
    case 'claimed':
      return {
        ...columns,
        claimedBy: JSON.stringify(lifecycle.claimedBy),
        claimedAt: lifecycle.claimedAt,
        leaseExpiresAt: lifecycle.leaseExpiresAt,
        progress: lifecycle.progress ? JSON.stringify(lifecycle.progress) : null,
      };
    case 'needs_input':
      return {
        ...columns,
        claimedBy: JSON.stringify(lifecycle.claimedBy),
        claimedAt: lifecycle.claimedAt,
        inputExpiresAt: lifecycle.expiresAt,
        progress: lifecycle.progress ? JSON.stringify(lifecycle.progress) : null,
        question: JSON.stringify(lifecycle.question),
      };
    case 'done':
      return {
        ...columns,
        closedBy: JSON.stringify(lifecycle.completedBy),
        closedAt: lifecycle.completedAt,
        outcome: lifecycle.outcome ?? null,
      };
    case 'cancelled':
    case 'failed':
      return {
        ...columns,
        closedBy: JSON.stringify(lifecycle.closedBy),
        closedAt: lifecycle.closedAt,
        reason: lifecycle.reason ?? null,
      };
  }
}

function assigneeFromRow(row: Record<string, unknown>): BoardAssignee {
  if (row.assignee_kind === 'agent') return { kind: 'agent', agentId: String(row.assignee_id) };
  if (row.assignee_kind === 'member') return { kind: 'member', membershipId: String(row.assignee_id) };
  return { kind: 'unassigned' };
}

function assigneeId(assignee: BoardAssignee): string | null {
  if (assignee.kind === 'agent') return assignee.agentId;
  if (assignee.kind === 'member') return assignee.membershipId;
  return null;
}

function messageFromRow(row: Record<string, unknown>): BoardMessage {
  const text = optionalString(row.text);
  return {
    id: String(row.id) as BoardMessageId,
    taskId: String(row.task_id) as BoardTaskId,
    ...(typeof row.seq === 'number' ? { seq: row.seq } : {}),
    author: parseJson<BoardActor>(row.author_json),
    kind: String(row.kind) as BoardMessageKind,
    ...(text === undefined ? {} : { text }),
    ...(row.data_json === null ? {} : { data: parseJson<Record<string, unknown>>(row.data_json) }),
    createdAt: Number(row.created_at),
  };
}

function eventFromRow(row: Record<string, unknown>): BoardEvent {
  const organizationId = String(row.organization_id);
  return {
    seq: Number(row.seq),
    organizationId,
    type: String(row.type) as BoardEventType,
    taskId: String(row.task_id) as BoardTaskId,
    scope: scopeFromRow(row),
    actor: parseJson<BoardActor>(row.actor_json),
    summary: String(row.summary),
    ...(row.detail_json === null ? {} : { detail: parseJson<Record<string, unknown>>(row.detail_json) }),
    createdAt: Number(row.created_at),
  };
}

/** A binding as the store keeps it: `threadTs` is empty while a card is still to open the thread. */
type StoredBinding = BoardSlackBinding;

function outboxFromRow(row: Record<string, unknown>): BoardOutboxRow {
  const posted = optionalString(row.posted_message_ts);
  return {
    id: String(row.id) as BoardOutboxId,
    organizationId: String(row.organization_id),
    taskId: String(row.task_id) as BoardTaskId,
    kind: String(row.kind) as BoardOutboxKind,
    idempotencyKey: String(row.idempotency_key),
    ...(row.payload_json === null ? {} : { payload: parseJson<Record<string, unknown>>(row.payload_json) }),
    status: String(row.status) as BoardOutboxStatus,
    revision: Number(row.revision),
    attempts: Number(row.attempts),
    nextAttemptAt: Number(row.next_attempt_at),
    workspaceId: String(row.workspace_id),
    channelId: String(row.channel_id),
    threadTs: String(row.thread_ts),
    ...(posted === undefined ? {} : { postedMessageTs: posted }),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    ...(row.settled_at === null ? {} : { settledAt: Number(row.settled_at) }),
  };
}

function parseJson<T>(value: unknown): T {
  return JSON.parse(String(value)) as T;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function chunks<T>(values: readonly T[]): T[][] {
  const out: T[][] = [];
  for (let index = 0; index < values.length; index += IN_CHUNK) out.push(values.slice(index, index + IN_CHUNK));
  return out;
}

function parseCursor(cursor: string): { updatedAt: number; id: string } {
  const match = typeof cursor === 'string' ? /^(\d{1,16}):(bt_[A-Za-z0-9-]{1,64})$/.exec(cursor) : null;
  if (!match) throw invalid('The cursor is not one this list returned.');
  return { updatedAt: Number(match[1]), id: match[2]! };
}

// ── Validation (the RPC boundary) ────────────────────────────────────────

function invalid(message: string): BoardError {
  return new BoardError('board_invalid_input', message);
}

function limitExceeded(message: string, details?: Record<string, string>): BoardError {
  return new BoardError('board_limit_exceeded', message, details);
}

function idempotencyConflict(): BoardError {
  return new BoardError(
    'board_idempotency_conflict',
    'That idempotency key was already used for a different change. Use a new key.',
  );
}

function requireId(value: unknown, field: string): asserts value is string {
  if (typeof value !== 'string' || value.trim() === '' || value.length > MAX_ID) {
    throw invalid(`${field} is required.`);
  }
}

function requireTime(value: unknown): asserts value is number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw invalid('The time is invalid.');
  }
}

function requireRevision(value: unknown): asserts value is number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) throw invalid('revision is a positive whole number.');
}

function requireSlackTs(value: unknown, field: string): asserts value is string {
  if (typeof value !== 'string' || value.length > MAX_SLACK_TS || !SLACK_TS.test(value)) throw invalid(`${field} is a Slack message ts.`);
}

function validSpeaker(speaker: BoardSlackSpeaker): void {
  if (speaker?.kind === 'installation') return;
  if (speaker?.kind === 'agent_app') {
    requireId(speaker.agentId, 'speaker.agentId');
    return;
  }
  throw invalid('speaker.kind is installation or agent_app.');
}

function requireText(value: unknown, field: string, max: number): string {
  if (typeof value !== 'string' || value.trim() === '' || value.length > max) {
    throw invalid(`${field} is 1 to ${max} characters.`);
  }
  return value;
}

function optionalText(value: unknown, field: string, max: number): string | undefined {
  return value === undefined ? undefined : requireText(value, field, max);
}

function boundedLimit(value: number | undefined, fallback: number, max: number): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 1 || value > max) throw invalid(`limit is 1 to ${max}.`);
  return value;
}

function retentionDaysOf(days: number): number {
  if (!Number.isSafeInteger(days) || days < 1 || days > 365) throw invalid('Retention is 1 to 365 days.');
  return days;
}

function validateActor(actor: BoardActor): void {
  if (typeof actor !== 'object' || actor === null) throw invalid('actor is required.');
  switch (actor.kind) {
    case 'member':
      requireId(actor.membershipId, 'actor.membershipId');
      requireText(actor.label, 'actor.label', MAX_LABEL);
      optionalText(actor.holderLabel, 'actor.holderLabel', MAX_LABEL);
      return;
    case 'external_client':
      requireId(actor.membershipId, 'actor.membershipId');
      requireText(actor.holderLabel, 'actor.holderLabel', MAX_LABEL);
      requireId(actor.clientId, 'actor.clientId');
      optionalText(actor.name, 'actor.name', MAX_LABEL);
      return;
    case 'agent':
      requireId(actor.agentId, 'actor.agentId');
      requireText(actor.label, 'actor.label', MAX_LABEL);
      return;
    case 'system':
      requireText(actor.label, 'actor.label', MAX_LABEL);
      return;
    default:
      throw invalid('actor.kind is member, external_client, agent or system.');
  }
}

function validateMutationBase(input: Omit<TaskMutationInput, 'taskId'>): void {
  requireId(input.organizationId, 'organizationId');
  validateActor(input.actor);
  requireText(input.idempotencyKey, 'idempotencyKey', MAX_KEY);
  requireTime(input.at);
}

function validLabels(labels: Readonly<Record<string, string>>): Array<[string, string]> {
  if (typeof labels !== 'object' || labels === null || Array.isArray(labels)) throw invalid('labels is an object.');
  const entries = Object.entries(labels);
  if (entries.length > MAX_LABELS) throw invalid(`A task has at most ${MAX_LABELS} labels.`);
  for (const [key, value] of entries) {
    requireText(key, 'A label name', MAX_LABEL_KEY);
    requireText(value, 'A label value', MAX_LABEL_VALUE);
  }
  return entries;
}

function validAssignee(assignee: BoardAssignee): BoardAssignee {
  if (assignee?.kind === 'agent') requireId(assignee.agentId, 'assignee.agentId');
  else if (assignee?.kind === 'member') requireId(assignee.membershipId, 'assignee.membershipId');
  else if (assignee?.kind !== 'unassigned') throw invalid('assignee.kind is unassigned, agent or member.');
  return assignee;
}

function optionalData(data: unknown): Record<string, unknown> | undefined {
  if (data === undefined) return undefined;
  if (typeof data !== 'object' || data === null || Array.isArray(data)) throw invalid('data is an object.');
  if (JSON.stringify(data).length > MAX_DATA) throw invalid(`data is at most ${MAX_DATA} characters of JSON.`);
  return data as Record<string, unknown>;
}

function validateCreate(input: CreateBoardTaskInput): {
  title: string;
  body?: string;
  labels: Record<string, string>;
  assignee: BoardAssignee;
  dependsOn: BoardTaskId[];
  binding?: Partial<BoardSlackBinding>;
} {
  validateMutationBase(input);
  const scope = input.scope;
  if (scope?.kind === 'channel') {
    requireId(scope.workspaceId, 'scope.workspaceId');
    requireId(scope.channelId, 'scope.channelId');
  } else if (scope?.kind === 'personal') {
    requireId(scope.ownerMembershipId, 'scope.ownerMembershipId');
    if (scope.organizationId !== input.organizationId) throw invalid('A personal scope belongs to the task\'s organization.');
  } else {
    throw invalid('scope.kind is channel or personal.');
  }
  if (!VISIBILITIES.includes(input.sourceVisibility)) throw invalid('sourceVisibility is public, private or unknown.');
  if (input.mode !== undefined && !MODES.includes(input.mode)) throw invalid('mode is live or practice.');
  const title = requireText(input.title, 'title', MAX_TITLE).trim();
  const body = optionalText(input.body, 'body', MAX_BODY);
  const entries = validLabels(input.labels ?? {});
  const assignee = validAssignee(input.assignee ?? { kind: 'unassigned' });
  const dependsOn = input.dependsOn ?? [];
  if (!Array.isArray(dependsOn) || dependsOn.length > MAX_DEPENDS_ON) {
    throw invalid(`A task depends on at most ${MAX_DEPENDS_ON} tasks.`);
  }
  for (const id of dependsOn) requireId(id, 'dependsOn');
  if (new Set(dependsOn).size !== dependsOn.length) throw invalid('dependsOn lists a task twice.');
  const binding = input.slackBinding;
  if (binding !== undefined) {
    requireId(binding.workspaceId, 'slackBinding.workspaceId');
    requireId(binding.channelId, 'slackBinding.channelId');
    requireId(binding.threadTs, 'slackBinding.threadTs');
    // A bound thread lives in the task's own Channel, so the card never
    // shows a task to people outside the scope it was created in.
    if (scope.kind !== 'channel' || binding.workspaceId !== scope.workspaceId || binding.channelId !== scope.channelId) {
      throw invalid('A Slack thread binding is in the task\'s own Channel.');
    }
  }
  if (input.postToSlack !== undefined && typeof input.postToSlack !== 'boolean') throw invalid('postToSlack is true or false.');
  if (input.postToSlack === true) {
    if (scope.kind !== 'channel') throw invalid('Only a Channel task posts to Slack.');
    if (binding !== undefined) throw invalid('A task tied to a Slack thread already posts there.');
  }
  return {
    title,
    ...(body === undefined ? {} : { body }),
    labels: Object.fromEntries(entries),
    assignee,
    dependsOn: [...dependsOn],
    ...(binding !== undefined
      ? { binding: { workspaceId: binding.workspaceId, channelId: binding.channelId, threadTs: binding.threadTs } }
      : input.postToSlack === true && scope.kind === 'channel'
        // No threadTs until Slack posts the card that opens the thread.
        ? { binding: { workspaceId: scope.workspaceId, channelId: scope.channelId } }
        : {}),
  };
}
