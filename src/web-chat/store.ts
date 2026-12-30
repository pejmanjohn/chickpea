import { answerBrowserActionInTransaction } from '../browser/actions.ts';
import { readHeldWorkspaceJob, readRunnerWorkspaceJob } from '../slack/held-workspace-turn.ts';
import { preserveSlackRichTextLinks } from '../slack/rich-text-links.ts';
import { TURN_JOB_TTL_MS } from '../slack/state-limits.ts';
import { webTurnSubject } from '../slack/web-conversation-binding.ts';
import { mintWebConversationId } from '../slack/web-conversation-id.ts';
import { BUILD_WEB_CONVERSATION_LEVEL, WEB_TURN_NEEDS_LEVEL, webProposalConversation } from '../slack/web-conversation-support.ts';
import { promisify } from '../state/async-facade.ts';
import { openStateDb, resolveStateDbPath } from '../state/node-state-db.ts';
import type { SqlParam, StateDb } from '../state/state-db.ts';
import { sameAuthority, webChatAuthority, webChatMembershipIsActive, type WebChatAuthorityFacts } from './authority.ts';
import { drainUnsharedWebChatFiles, WEB_CHAT_STAGED_TTL_MS } from './file-sweep.ts';
import { deleteWebChatMessageFiles, keepWebChatFile, readWebChatFile, shareWebChatFiles } from './files.ts';
import { retireWebConversationsOf } from './retire.ts';
import { conversationOf, messageOf, optional, parsed, text } from './rows.ts';
import { installWebChatSchema } from './schema.ts';
import type {
  WebChatConversation,
  WebChatMessage,
  WebChatModal,
  WebChatPanelRequest,
  WebChatPanelResponse,
  WebChatPerson,
  WebChatRequest,
  WebChatResponse,
  WebBrowserReply,
  WebChatAuthority,
  WebChatStore,
  WebRetirementRequest,
  WebRetirementResponse,
  WebSendRecord,
  WebTurnAdmissionRequest,
  WebTurnAdmissionResponse,
  WebTurnStop,
} from './types.ts';

/** The answer for a generation that is not live. */
const WEB_CHAT_REFUSED: WebChatResponse = { ok: false, error: 'channel_not_found' };

type Row = Record<string, unknown>;
type WebSubject = NonNullable<ReturnType<typeof webTurnSubject>>;
type AuthoritySubject = Pick<WebChatConversation, 'workspaceId' | 'membershipId' | 'agentId' | 'slackUserId'>;
type Failure = Extract<WebChatResponse, { ok: false }>;
type Patch = Record<string, SqlParam>;

const MAX_PAGE = 1_000;
/** Ten digits hold a `ts` until the year 2286, the width of every Slack `ts` today. */
const TS_SECONDS_WIDTH = 10;
/** How long a trigger opens a modal. Slack allows three seconds; a web turn's hops take longer. */
export const WEB_CHAT_TRIGGER_TTL_MS = 30_000;
/** How long one call holds a send's message while it reads its words: longer than that reading takes. */
export const WEB_SEND_JUDGING_MS = 30_000;
/** A conversation's rows, in every table: its retirement deletes by the same two columns. */
const HERE = 'workspace_id = ? AND channel_id = ?';
const here = ({ workspaceId, channelId }: { workspaceId: string; channelId: string }): SqlParam[] => [workspaceId, channelId];
/** A message the conversation's readers see: neither deleted nor shown to one person only. */
const visible = (alias = '') => `${alias}deleted_at IS NULL AND ${alias}ephemeral_recipient IS NULL`;

export type { WebChatPerson };

/** How long the first answer to a press, Stop or New chat is kept for a repeat of its key. */
export const WEB_CHAT_ANSWER_TTL_MS = 24 * 60 * 60_000;
/** How long a key stays with the request that reserved it and has not answered: longer than any action runs. */
export const WEB_CHAT_RESERVATION_TTL_MS = 60_000;
/** What a Stop's reservation is bound to when the conversation had no turn to stop. */
export const WEB_STOP_NO_TURN = 'none';
const ANSWER_KEYED = 'workspace_id = ? AND membership_id = ? AND agent_id = ? AND idempotency_key = ?';
/** The key's reservation while `owner` holds it unanswered. */
const ANSWER_HELD = `${ANSWER_KEYED} AND owner = ? AND fingerprint = ? AND answer_json = ''`;
/** The deleted messages a resync names at most. */
const MAX_RESYNC_DELETED = 1_000;

/**
 * Web conversations in the installation's state database. Synchronous, so a
 * Durable Object and Node run the same SQL, and each method is one
 * transaction: a `ts` is minted, and a generation checked live, in the
 * transaction that writes. A store below the level a web turn needs starts
 * no generation and admits nothing, whoever asks.
 */
export class WebChatStoreLogic {
  constructor(
    private readonly db: StateDb,
    private readonly now: () => number = Date.now,
    /** This build's, unless a test names another. */
    private readonly level: number = BUILD_WEB_CONVERSATION_LEVEL,
  ) {
    installWebChatSchema(db);
  }

  private get supported(): boolean {
    return this.level >= WEB_TURN_NEEDS_LEVEL;
  }

  sweepFiles(at: number): number { return drainUnsharedWebChatFiles(this.db, at); }

  /** The person's live conversation with the Agent, started when there is none. */
  open(person: WebChatPerson): WebChatConversation {
    return this.db.transaction(() => {
      const live = this.db.get(
        `SELECT * FROM web_chat_conversations
         WHERE workspace_id = ? AND membership_id = ? AND agent_id = ? AND retired_at IS NULL`,
        person.workspaceId,
        person.membershipId,
        person.agentId,
      );
      return live ? conversationOf(live) : this.start(person, crypto.randomUUID(), 1);
    });
  }

  /**
   * Retires a live generation: tombstones its channel id and deletes its
   * conversation (retireWebConversationsOf). False when it is not live.
   */
  retire(workspaceId: string, channelId: string): boolean {
    return this.db.transaction(() => retireWebConversationsOf(this.db, { workspaceId, channelId }, this.now()) > 0);
  }

  /**
   * New chat: retires the generation and starts the next, together, for the
   * Slack user its person is linked to now. Undefined when it is not live.
   */
  restart(workspaceId: string, channelId: string, slackUserId?: string): WebChatConversation | undefined {
    if (!this.supported) return undefined;
    return this.db.transaction(() => {
      const retired = this.live(workspaceId, channelId);
      if (!retired) return undefined;
      retireWebConversationsOf(this.db, { workspaceId, channelId }, this.now());
      return this.start({ ...retired, slackUserId: slackUserId ?? retired.slackUserId }, retired.id, retired.generation + 1);
    });
  }

  /** New chat, and the stop of a running turn (WebRetirementRequest), over this database. `stop` decides a stop in the turn queue. */
  retirement(request: WebRetirementRequest, stop?: WebTurnStop): WebRetirementResponse {
    if (request.op === 'restart') {
      const conversation = this.restart(request.workspaceId, request.channelId, request.slackUserId);
      return { op: 'restart', ...(conversation ? { conversation } : {}) };
    }
    if (request.op !== 'stop' || !this.supported || !stop) return { op: 'unsupported' };
    return this.db.transaction((): WebRetirementResponse => {
      const live = this.live(request.workspaceId, request.channelId);
      if (!live || live.membershipId !== request.membershipId) return { op: 'stop' };
      const { reservation } = request;
      const held = reservation &&
        [live.workspaceId, live.membershipId, live.agentId, reservation.key, reservation.owner, reservation.fingerprint];
      if (held) {
        const row = this.db.get(`SELECT target FROM web_chat_answers WHERE ${ANSWER_HELD}`, ...held);
        if (typeof row?.target === 'string') return { op: 'stop', target: row.target };
        if (!row) return { op: 'stop' };
      }
      const thread = `${request.workspaceId}:${request.channelId}:`;
      const decision = live.rootTs && [`${thread}${live.rootTs}`, `${thread}dm`].includes(request.threadKey)
        ? stop({ kind: 'stop', threadKey: request.threadKey, source: 'button', stopperUserId: live.slackUserId, agentId: live.agentId })
        : undefined;
      if (!held) return { op: 'stop', ...optional('decision', decision) };
      const target = decision?.outcome === 'stopped' ? decision.stop.headId : WEB_STOP_NO_TURN;
      this.db.run(`UPDATE web_chat_answers SET target = ? WHERE ${ANSWER_HELD}`, target, ...held);
      return { op: 'stop', ...optional('decision', decision), target };
    });
  }

  /** Retired channel ids, oldest first. They are kept: each refuses every later write to its conversation. */
  tombstones(workspaceId: string): string[] {
    return this.db.all(
      'SELECT channel_id FROM web_chat_tombstones WHERE workspace_id = ? ORDER BY retired_at, channel_id',
      workspaceId,
    ).map((row) => String(row.channel_id));
  }

  /**
   * Stores the person's message. A repeat of its client message id returns
   * the message stored first and writes nothing.
   */
  appendPersonMessage(input: {
    workspaceId: string;
    channelId: string;
    clientMessageId: string;
    text: string;
  }): WebChatResponse & { duplicate?: true } {
    return this.db.transaction(() => {
      const conversation = this.live(input.workspaceId, input.channelId);
      if (!conversation) return WEB_CHAT_REFUSED;
      if (!CLIENT_MESSAGE_ID.test(input.clientMessageId)) return fail('invalid_arguments');
      const earlier = this.sent(conversation, input.clientMessageId);
      if (earlier) return { ok: true, conversation, message: earlier, duplicate: true };
      return this.insert(conversation, {
        author: conversation.slackUserId,
        thread_ts: conversation.rootTs ?? null,
        text: input.text,
        client_message_id: input.clientMessageId,
      });
    });
  }

  /**
   * Admits work into the conversation in one transaction: the generation is
   * checked live and the turn its person's, the authority the chat rule was
   * decided from is checked unchanged, and for a person's send its `ts` is
   * checked to follow every message and its message is stored with the turn
   * `admit` queues. A send that is refused, or whose turn was claimed
   * already, stores nothing. A send admitted with the `ts` and text its
   * message was stored under (by `store`, or a typed stop whose run had
   * ended) queues its turn and stores nothing more. The message records the
   * send (WebSendRecord): its admission answers its browser step and
   * declines its change set, once, and a send admitted before is admitted
   * no more. A message stored by an earlier call answers only the change
   * set and browser step that call's reading named, so a send recovered
   * after they are gone is admitted as conversation.
   */
  admitTurn<Admission extends WebAdmittedTurn, Result extends { claimed: boolean }>(
    request: WebTurnAdmissionRequest<Admission>,
    admit: (admission: Admission) => Result,
  ): WebTurnAdmissionResponse<Result> {
    if (!this.supported) return refuse('unsupported');
    return this.db.transaction((): WebTurnAdmissionResponse<Result> => {
      if (request.kind === 'prepare') {
        const conversation = this.live(request.workspaceId, request.channelId);
        if (!conversation) return refuse('conversation_replaced');
        // Before anything of the conversation is compared or answered: only its own person asks.
        const { person } = request;
        if (conversation.agentId !== person.agentId || conversation.membershipId !== person.membershipId ||
            conversation.slackUserId !== person.slackUserId) {
          return refuse('chat_unavailable');
        }
        if (request.authority && !sameAuthority(request.authority, this.authority(conversation))) return refuse('authority_changed');
        if (!CLIENT_MESSAGE_ID.test(request.clientMessageId)) return refuse('invalid_message');
        const earlier = this.sent(conversation, request.clientMessageId);
        const coordinates = { ts: earlier?.ts ?? this.mintTs(conversation), ...optional('rootTs', conversation.rootTs) };
        // Whether the id was sent before, with what text, and the conversation itself: only under an authority the store still reads.
        if (!request.authority) return { ok: true, kind: 'prepared', ...coordinates };
        if (earlier && (earlier.text !== request.text || earlier.files?.[0]?.id !== request.fileId)) return refuse('duplicate_message');
        return { ok: true, kind: 'prepared', ...coordinates, conversation, ...optional('earlier', earlier) };
      }
      const turn = request.kind === 'store' ? request.turn : request.admission.turnJob?.turn;
      const conversation = turn && this.live(turn.workspaceId, turn.channelId);
      if (!conversation || turn.userId !== conversation.slackUserId) return refuse('conversation_replaced');
      if (!request.authority || !sameAuthority(request.authority, this.authority(conversation))) return refuse('authority_changed');
      const { send } = request;
      if (!send) {
        const result = admit((request as { admission: Admission }).admission);
        const answered = result.claimed && request.kind === 'admit' && request.browserReply !== undefined &&
          this.answerBrowserStep(request.browserReply, turn, conversation);
        return { ok: true, kind: 'admitted', conversation, result, ...(answered ? { browserAnswered: true as const } : {}) };
      }
      if (!CLIENT_MESSAGE_ID.test(send.clientMessageId)) return refuse('invalid_message');
      const earlier = this.sent(conversation, send.clientMessageId);
      if (earlier) {
        if (earlier.text !== send.text || earlier.files?.[0]?.id !== send.fileId) return refuse('duplicate_message');
        if (earlier.ts !== turn.messageTs) return refuse('ts_conflict');
      } else {
        const last = this.db.get(`SELECT MAX(ts) AS ts FROM web_chat_messages WHERE ${HERE}`, ...here(conversation))?.ts;
        if (!SLACK_TS.test(turn.messageTs) || (typeof last === 'string' && microsOf(turn.messageTs) <= microsOf(last))) {
          return refuse('ts_conflict');
        }
        if (turn.threadTs !== (conversation.rootTs ?? turn.messageTs)) return refuse('ts_conflict');
      }
      const at = this.now();
      if (!earlier && send.fileId && !this.db.get(
        `SELECT 1 AS ready FROM web_chat_files WHERE ${HERE} AND file_id = ? AND message_ts IS NULL AND created_at > ?`,
        ...here(conversation), send.fileId, at - WEB_CHAT_STAGED_TTL_MS,
      )) return refuse('invalid_message');
      const record = earlier && this.sendRecord(conversation, earlier.ts);
      const admitted = record !== undefined && 'admitted' in record;
      const judged = record && 'judging' in record ? record.judging : undefined;
      // Another call's hold stands until it lapses, and a call that judged under a hold since replaced never commits.
      if (judged && judged.by !== request.judging && (judged.until > at || (request.kind === 'admit' && request.judging !== undefined))) {
        return refuse('judging');
      }
      /** A message stored before this call answers only what its first reading named. */
      const bound = (id: string, named: string | undefined): boolean => !earlier || id === named;
      /** Leaves `next` on the send's message, storing the message when the conversation does not hold it. */
      const write = (next: WebSendRecord | undefined): WebChatConversation => {
        const json = next ? JSON.stringify(next) : null;
        if (!earlier) {
          const files = send.fileId ? shareWebChatFiles(this.db, conversation, [send.fileId], turn.messageTs) : [];
          return (this.insert(conversation, {
            ...(files.length ? { files_json: JSON.stringify(files) } : {}),
            author: conversation.slackUserId,
            thread_ts: conversation.rootTs ?? null,
            text: send.text,
            client_message_id: send.clientMessageId,
            send_json: json,
          }, turn.messageTs) as { conversation: WebChatConversation }).conversation;
        }
        this.db.run(`UPDATE web_chat_messages SET send_json = ? WHERE ${HERE} AND ts = ?`, json, ...here(conversation), earlier.ts);
        return conversation;
      };
      if (request.kind === 'store') {
        if (admitted) return { ok: true, kind: 'stored', conversation, admitted, answers: false };
        // The first reading names what the message answers; a later one keeps it.
        const proposalId = earlier ? judged?.proposalId : request.proposalId;
        const browserStepId = earlier ? judged?.browserStepId : request.browserStepId;
        const held = write({
          judging: {
            by: request.judging, until: at + WEB_SEND_JUDGING_MS,
            ...optional('proposalId', proposalId), ...optional('browserStepId', browserStepId),
          },
        });
        const answers = bound(request.proposalId, judged?.proposalId) && (!earlier || this.proposalPending(request.proposalId));
        return { ok: true, kind: 'stored', conversation: held, admitted, answers };
      }
      // Admitted once: a repeat claims nothing and answers nothing, whatever became of the claims its admission took.
      if (admitted) return { ok: true, kind: 'admitted', conversation, result: { claimed: false } as Result, stored: true };
      const approvedProposalId = request.admission.turnJob?.turn.managementApprovalProposalId;
      if (approvedProposalId !== undefined && !bound(approvedProposalId, judged?.proposalId)) return refuse('judging');
      const result = admit(request.admission);
      if (!result.claimed) return { ok: true, kind: 'admitted', conversation, result, ...(earlier ? { stored: true as const } : {}) };
      // A stop or check-in the thread's run did not take is settled by its caller, which may admit the message again.
      const steered = (result as { steered?: { outcome?: string } }).steered?.outcome;
      if (steered !== undefined && steered !== 'stopped' && steered !== 'check_in') {
        return { ok: true, kind: 'admitted', conversation: write(record), result, stored: true };
      }
      const { browserReply, declinedProposalId } = request;
      const job = request.admission.turnJob;
      const browserAnswered = browserReply !== undefined && bound(browserReply.id, judged?.browserStepId) &&
        this.answerBrowserStep(browserReply, turn, conversation);
      const declined = declinedProposalId !== undefined && approvedProposalId === undefined &&
        bound(declinedProposalId, judged?.proposalId) && this.declineProposal(conversation, declinedProposalId, at);
      const proposalId = approvedProposalId ?? declinedProposalId;
      return {
        ok: true, kind: 'admitted', result, stored: true,
        conversation: write({
          admitted: {
            at,
            ...(steered === undefined && job?.id !== undefined ? { turnId: job.id } : {}),
            ...(browserReply ? { browser: { id: browserReply.id, word: browserReply.word, answered: browserAnswered } } : {}),
            ...(proposalId === undefined ? {} : {
              proposal: approvedProposalId === undefined
                ? { id: proposalId, decision: 'decline' as const, declined }
                : { id: proposalId, decision: 'approve' as const },
            }),
          },
        }),
        ...(browserAnswered ? { browserAnswered: true as const } : {}),
        ...(declined ? { declined: true as const } : {}),
      };
    });
  }

  private workspaceJob(state: 'held' | 'runner', runId: string) {
    if (!this.supported) return;
    if (state === 'held') return readHeldWorkspaceJob(this.db, runId, 'web');
    const row = readRunnerWorkspaceJob(this.db, runId);
    return row?.mode === 'web' ? row.job : undefined;
  }

  /** Only the coordinates the state owner needs to ask authorizeWebTurn. */
  heldWorkspaceSubject(runId: string): WebSubject | undefined {
    const job = this.workspaceJob('held', runId);
    return job && webTurnSubject(job.turn, job.assignment.agentId);
  }

  /** Authorize the pending runner's own send before a first invocation. */
  runnerWorkspaceSubject(runId: string): WebSubject | undefined {
    const job = this.workspaceJob('runner', runId);
    return job && webTurnSubject(job.turn, job.assignment.agentId);
  }

  /** Recheck that send inside the installation's invocation transaction. */
  runnerWorkspaceTurnInTransaction(runId: string, expected: WebSubject, passed: WebChatAuthority) {
    return this.workspaceSend('runner', runId, expected, passed)?.job;
  }

  /**
   * State owner only, after authorizeWebTurn passed for this subject. Read
   * the hold again with its original send and the still-live generation in
   * one snapshot. The caller still has to match Work, the selected profile
   * and the original execution before observing a result. A failed store
   * read can throw. The caller must leave the hold in place on failure.
   */
  heldWorkspaceTurn(runId: string, expected: WebSubject, passed: WebChatAuthority) {
    return this.db.transaction(() => this.heldWorkspaceTurnInTransaction(runId, expected, passed));
  }

  /** The installation already holds its transaction when recording usage. */
  heldWorkspaceTurnInTransaction(runId: string, expected: WebSubject, passed: WebChatAuthority) {
    return this.workspaceSend('held', runId, expected, passed)?.job;
  }

  /**
   * Local state owner only. A usage observer can still reconcile an earlier
   * turn after the person has moved on. A first reply must also be for the
   * latest send, with no later message or recorded Stop. Check under the
   * same installation transaction as publication. This does not replace an
   * exclusive grant, revocation check or proof that the old writer is gone.
   */
  heldWorkspaceReplyInTransaction(runId: string, expected: WebSubject, passed: WebChatAuthority) {
    const send = this.workspaceSend('held', runId, expected, passed);
    if (!send) return;
    const { job, admittedAt, createdAt } = send;
    const at = this.now();
    // A person can act while the stored message is being judged. Start
    // before that interval and stop once either history could be missing.
    const since = Math.min(admittedAt, createdAt, Math.floor(microsOf(job.turn.messageTs) / 1_000));
    if (!Number.isSafeInteger(since) || !Number.isSafeInteger(at) || at < admittedAt ||
        at - since >= Math.min(WEB_CHAT_ANSWER_TTL_MS, TURN_JOB_TTL_MS)) return;
    // Even hidden and deleted messages count. The store mints increasing,
    // fixed-width timestamps within one conversation generation.
    if (this.db.get(
      `SELECT 1 FROM web_chat_messages WHERE ${HERE} AND ts > ? LIMIT 1`,
      ...here(job.turn), job.turn.messageTs,
    )) return;
    // A control on an earlier message can admit another turn without
    // inserting a message. Include a press still being processed, too.
    const thread = `${job.turn.workspaceId}:${job.turn.channelId}`;
    if (this.db.get(
      `SELECT 1 FROM turn_jobs WHERE thread_key >= ? AND thread_key < ?
         AND id <> ? AND (delivered = 0 OR enqueued_at >= ?) LIMIT 1`,
      `${thread}:`, `${thread};`, job.id, since,
    )) return;
    // A Stop can find no pending turn after this job is held. Its key's
    // reservation can predate admission even when the decision came later.
    // Without a decision timestamp, a retained no-target Stop is ambiguous.
    if (this.db.get(
      `SELECT 1 FROM web_chat_answers
       WHERE workspace_id = ? AND membership_id = ? AND agent_id = ?
         AND (created_at >= ? OR leased_at >= ? OR answer_json = ''
           OR (action = 'stop' AND (target IS NULL OR target IN (?, ?)))) LIMIT 1`,
      expected.workspaceId, expected.actorMembershipId, expected.agentId, since, since, WEB_STOP_NO_TURN, job.id,
    )) return;
    return job;
  }

  private workspaceSend(state: 'held' | 'runner', runId: string, expected: WebSubject, passed: WebChatAuthority) {
    if (!expected || !passed) return;
    const job = this.workspaceJob(state, runId);
    if (!job) return;
    const { turn, assignment } = job;
    const { workspaceId, channelId, actorMembershipId, userId, agentId } = expected;
    if (turn.workspaceId !== workspaceId || turn.channelId !== channelId || turn.actorMembershipId !== actorMembershipId ||
        turn.userId !== userId || assignment.agentId !== agentId) return;
    const conversation = this.live(workspaceId, channelId);
    if (!conversation || conversation.agentId !== agentId || conversation.membershipId !== actorMembershipId ||
        conversation.slackUserId !== userId || conversation.rootTs !== turn.threadTs) return;
    const facts = this.authorityFacts(conversation, true);
    if (!webChatMembershipIsActive(facts) || facts.agentRevision !== assignment.agent.revision ||
        !sameAuthority(passed, webChatAuthority(facts))) return;
    try {
      const message = this.shown(conversation, turn.messageTs);
      // Web sends keep the original text. The queued DM was normalized without Slack blocks.
      if (message?.author !== userId || preserveSlackRichTextLinks(message.text, undefined) !== turn.text ||
          message.files?.length ||
          (message.threadTs ?? message.ts) !== turn.threadTs || !message.clientMessageId ||
          !CLIENT_MESSAGE_ID.test(message.clientMessageId) ||
          turn.eventId !== `web:${channelId}:${message.clientMessageId}`) return;
      const record = this.sendRecord(conversation, turn.messageTs);
      if (!record || 'judging' in record || record.admitted.turnId !== job.id ||
          !Number.isSafeInteger(record.admitted.at) || record.admitted.browser !== undefined ||
          record.admitted.proposal !== undefined) return;
      return { job, admittedAt: record.admitted.at, createdAt: message.createdAt };
    } catch {
      // An unreadable send cannot identify the request.
      return;
    }
  }

  /** What a person's send recorded on its message (WebSendRecord). Undefined for a send only stored. */
  private sendRecord(conversation: WebChatConversation, ts: string): WebSendRecord | undefined {
    return parsed<WebSendRecord>(
      this.db.get(`SELECT send_json FROM web_chat_messages WHERE ${HERE} AND ts = ?`, ...here(conversation), ts)?.send_json,
    );
  }

  /**
   * The browser step a send's reply was read against, answered with its
   * admitted message: only a step in the admitted turn's own thread, held by
   * the conversation's Agent for its person. False leaves every step as it is.
   */
  private answerBrowserStep(
    reply: WebBrowserReply,
    turn: NonNullable<WebAdmittedTurn['turnJob']>['turn'],
    conversation: WebChatConversation,
  ): boolean {
    const { scope } = reply;
    if (
      scope.workspaceId !== turn.workspaceId || scope.channelId !== turn.channelId ||
      ![turn.threadTs, turn.sessionThreadTs].includes(scope.threadTs) ||
      scope.agentId !== conversation.agentId || scope.actorSlackUserId !== conversation.slackUserId ||
      (scope.actorMembershipId !== undefined && scope.actorMembershipId !== conversation.membershipId)
    ) {
      return false;
    }
    try {
      return answerBrowserActionInTransaction(this.db, { ...reply, messageTs: turn.messageTs, now: this.now() });
    } catch {
      return false;
    }
  }

  /** Whether a change set still waits for its person's answer. One that cannot be read does not. */
  private proposalPending(proposalId: string): boolean {
    try {
      return this.db.get('SELECT status FROM management_change_set_proposals WHERE proposal_id = ?', proposalId)?.status === 'pending';
    } catch {
      return false;
    }
  }

  /**
   * Retires the change set a send's words decline: one still waiting, made in
   * this conversation by its person. False leaves every change set as it is.
   */
  private declineProposal(conversation: WebChatConversation, proposalId: string, at: number): boolean {
    try {
      const proposal = this.db.get(
        'SELECT actor_membership_id, approval_scope_key FROM management_change_set_proposals WHERE proposal_id = ?', proposalId,
      );
      const made = proposal && webProposalConversation({ kind: 'stored' }, text(proposal.approval_scope_key));
      if (
        !made || made.workspaceId !== conversation.workspaceId || made.channelId !== conversation.channelId ||
        proposal.actor_membership_id !== conversation.membershipId
      ) {
        return false;
      }
      return this.db.run(
        `UPDATE management_change_set_proposals SET status = 'stale', updated_at = ? WHERE proposal_id = ? AND status = 'pending'`,
        at, proposalId,
      ).changes === 1;
    } catch {
      return false;
    }
  }

  /**
   * The authority a person's access to the conversation's Agent is decided
   * from, as the installation's identity and config stores hold it in this
   * database now. A table that is missing reads as nothing, which matches no
   * authority a caller read.
   */
  authority(conversation: AuthoritySubject): WebChatAuthority {
    return webChatAuthority(this.authorityFacts(conversation, false));
  }

  private authorityFacts(conversation: AuthoritySubject, strict: boolean): WebChatAuthorityFacts {
    const read = (sql: string, ...params: SqlParam[]): Row[] => {
      if (strict) return this.db.all(sql, ...params);
      try {
        return this.db.all(sql, ...params);
      } catch {
        return [];
      }
    };
    const [membership] = read(
      'SELECT status, role, organization_id FROM identity_memberships WHERE membership_id = ?', conversation.membershipId,
    );
    const [overlay] = read(
      'SELECT organization_id, access_status FROM identity_membership_access_overlays WHERE membership_id = ?',
      conversation.membershipId,
    );
    const [linked] = read(
      'SELECT membership_id FROM identity_slack_bindings WHERE slack_team_id = ? AND slack_user_id = ? LIMIT 1',
      conversation.workspaceId, conversation.slackUserId,
    );
    const [agent] = read('SELECT revision FROM config_agents WHERE id = ?', conversation.agentId);
    const grants = read(
      `SELECT channel_id, status, revision FROM config_agent_channel_grants
       WHERE workspace_id = ? AND agent_id = ? ORDER BY channel_id`,
      conversation.workspaceId, conversation.agentId,
    );
    return {
      membershipId: conversation.membershipId,
      slackUserId: conversation.slackUserId,
      membership: membership && {
        status: String(membership.status), role: String(membership.role), organizationId: String(membership.organization_id),
      },
      overlay: overlay && { organizationId: String(overlay.organization_id), accessStatus: String(overlay.access_status) },
      linkedMembershipId: linked && String(linked.membership_id),
      agentId: conversation.agentId,
      agentRevision: agent && Number(agent.revision),
      grants: grants.map((grant) => ({
        channelId: String(grant.channel_id), status: String(grant.status), revision: Number(grant.revision),
      })),
    };
  }

  /**
   * A trigger for one modal in the conversation, as `views.open` takes it:
   * it opens one modal, once, until it expires. Undefined when the
   * generation is not live.
   */
  issueTrigger(workspaceId: string, channelId: string): string | undefined {
    const issued = this.execute({ op: 'issue_trigger', workspaceId, channelId });
    return issued.ok ? issued.triggerId : undefined;
  }

  /**
   * What `viewerSlackUserId` sees that changed after revision `since`:
   * deleted messages as well, and the ephemeral ones sent to them.
   */
  read(input: {
    workspaceId: string;
    channelId: string;
    viewerSlackUserId: string;
    since?: number;
  }): WebChatResponse {
    return this.db.transaction(() => {
      const conversation = this.live(input.workspaceId, input.channelId);
      if (!conversation) return WEB_CHAT_REFUSED;
      const messages = this.db.all(
        `SELECT * FROM web_chat_messages WHERE ${HERE} AND revision > ?
           AND (ephemeral_recipient IS NULL OR ephemeral_recipient = ?) ORDER BY ts`,
        ...here(conversation),
        input.since ?? 0,
        input.viewerSlackUserId,
      ).map(messageOf);
      return { ok: true, conversation, messages };
    });
  }

  /** What Admin's chat routes ask (WebChatPanelRequest). A store that starts no web conversation serves none. */
  panel(request: WebChatPanelRequest): WebChatPanelResponse {
    if (!this.supported) return { ok: false, error: 'unsupported' };
    if (request.op === 'open') return { ok: true, op: 'open', conversation: this.open(request.person) };
    if (request.op === 'answer') return this.answer(request);
    return this.db.transaction((): WebChatPanelResponse => {
      const live = this.live(request.workspaceId, request.channelId);
      if (!live) return { ok: false, error: 'conversation_replaced' };
      const seen = `${HERE} AND (ephemeral_recipient IS NULL OR ephemeral_recipient = ?)`;
      if (request.op === 'file') {
        return { ok: true, op: 'file', conversation: live, ...optional('file', readWebChatFile(this.db, live, request.fileId, request.viewerSlackUserId)) };
      }
      if (request.op === 'message') {
        const row = this.db.get(
          `SELECT * FROM web_chat_messages WHERE ${seen} AND deleted_at IS NULL AND ts = ?`,
          ...here(live), request.viewerSlackUserId, request.ts,
        );
        if (!row) return { ok: true, op: 'message', conversation: live };
        if (!request.touch) return { ok: true, op: 'message', conversation: live, message: messageOf(row) };
        const conversation = this.bump(live);
        this.db.run(
          `UPDATE web_chat_messages SET revision = ? WHERE ${HERE} AND ts = ?`, conversation.revision, ...here(live), request.ts,
        );
        return { ok: true, op: 'message', conversation, message: { ...messageOf(row), revision: conversation.revision } };
      }
      const { conversation, changedAt } = this.noteAgent(live);
      const viewer = [...here(conversation), request.viewerSlackUserId];
      const agentChanged = request.since !== undefined && changedAt > request.since;
      const running = this.running(conversation);
      const limit = Math.min(Math.max(Math.trunc(request.limit) || 1, 1), MAX_PAGE);
      let deleted: WebChatMessage[] = [];
      if (request.since !== undefined) {
        const changed = this.db.all(
          `SELECT * FROM web_chat_messages WHERE ${seen} AND revision > ? ORDER BY ts LIMIT ?`, ...viewer, request.since, limit + 1,
        );
        if (changed.length <= limit) return { ok: true, op: 'read', conversation, messages: changed.map(messageOf), agentChanged, running };
        deleted = this.db.all(
          `SELECT * FROM web_chat_messages WHERE ${seen} AND revision > ? AND deleted_at IS NOT NULL ORDER BY ts DESC LIMIT ?`,
          ...viewer, request.since, MAX_RESYNC_DELETED,
        ).map(messageOf);
      }
      const before = request.since === undefined ? request.before : undefined;
      const rows = this.db.all(
        `SELECT * FROM web_chat_messages WHERE ${seen} AND deleted_at IS NULL${before === undefined ? '' : ' AND ts < ?'}
         ORDER BY ts DESC LIMIT ?`,
        ...viewer, ...(before === undefined ? [] : [before]), limit + 1,
      );
      const messages = rows.slice(0, limit).map(messageOf).reverse();
      return {
        ok: true, op: 'read', conversation, messages: [...deleted, ...messages], agentChanged, running,
        ...(rows.length > limit ? { older: messages[0]!.ts } : {}),
        ...(request.since === undefined ? {} : { resync: true as const }),
      };
    });
  }

  /**
   * Whether the conversation holds a turn that has not ended, as the turn
   * queue of the same database keeps it. The queue's own listing of a DM's
   * running threads takes no web conversation.
   */
  private running(conversation: WebChatConversation): boolean {
    const thread = `${conversation.workspaceId}:${conversation.channelId}`;
    try {
      return this.db.get(
        `SELECT 1 FROM turn_jobs WHERE thread_key >= ? AND thread_key < ? AND delivered = 0 AND status != 'recovery_required'
           AND execution_authority = 'legacy' LIMIT 1`,
        `${thread}:`, `${thread};`,
      ) !== undefined;
    } catch {
      // A database with no turn queue runs no turn.
      return false;
    }
  }

  /**
   * The conversation, with the revision at which its Agent's configuration
   * was last seen to change. A change counts as a write, so a reader that
   * asks for what followed its revision learns of it once.
   */
  private noteAgent(conversation: WebChatConversation): { conversation: WebChatConversation; changedAt: number } {
    const row = this.db.get(
      `SELECT agent_revision AS seen, agent_changed_revision AS changed_at FROM web_chat_conversations WHERE ${HERE}`,
      ...here(conversation),
    );
    const changedAt = Number(row?.changed_at ?? 0);
    let now: unknown;
    try {
      now = this.db.get('SELECT revision FROM config_agents WHERE id = ?', conversation.agentId)?.revision;
    } catch {
      // A database with no Agents has none to change.
    }
    if (typeof now !== 'number' || now === row?.seen) return { conversation, changedAt };
    if (row?.seen === null || row?.seen === undefined) {
      this.db.run(`UPDATE web_chat_conversations SET agent_revision = ? WHERE ${HERE}`, now, ...here(conversation));
      return { conversation, changedAt };
    }
    const next = this.bump(conversation, { agent_revision: now, agent_changed_revision: conversation.revision + 1 });
    return { conversation: next, changedAt: next.revision };
  }

  /**
   * The key's reservation and first answer (WebChatPanelRequest). Answers
   * past their day and reservations that ran out are dropped first, so
   * neither is read again. A reservation with a target is kept its day, for
   * whichever request takes it over. The day runs from the key's first
   * reservation: a takeover renews the hold alone, and an answer nothing.
   */
  private answer(request: Extract<WebChatPanelRequest, { op: 'answer' }>): WebChatPanelResponse {
    const { person, fingerprint, owner } = request;
    const key = [person.workspaceId, person.membershipId, person.agentId, request.key];
    const keyed = ANSWER_KEYED;
    const mine = ANSWER_HELD;
    return this.db.transaction((): WebChatPanelResponse => {
      const at = this.now();
      this.db.run(
        `DELETE FROM web_chat_answers WHERE created_at < ? OR (answer_json = '' AND target IS NULL AND created_at < ?)`,
        at - WEB_CHAT_ANSWER_TTL_MS, at - WEB_CHAT_RESERVATION_TTL_MS,
      );
      const settling = request.release || request.answer !== undefined;
      if (request.release) {
        this.db.run(`DELETE FROM web_chat_answers WHERE ${mine} AND target IS NULL`, ...key, owner, fingerprint);
        this.db.run(`UPDATE web_chat_answers SET owner = NULL WHERE ${mine}`, ...key, owner, fingerprint);
      } else if (request.answer !== undefined) {
        this.db.run(`UPDATE web_chat_answers SET answer_json = ? WHERE ${mine}`, request.answer, ...key, owner, fingerprint);
      }
      const row = this.db.get(`SELECT fingerprint, answer_json, owner, target, COALESCE(leased_at, created_at) AS leased_at FROM web_chat_answers WHERE ${keyed}`, ...key);
      if (!row) {
        if (settling) return { ok: true, op: 'answer', state: 'reserved' };
        this.db.run(
          `INSERT INTO web_chat_answers
             (workspace_id, membership_id, agent_id, action, idempotency_key, fingerprint, owner, answer_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, '', ?)`,
          person.workspaceId, person.membershipId, person.agentId, request.action, request.key, fingerprint, owner, at,
        );
        return { ok: true, op: 'answer', state: 'reserved' };
      }
      if (row.fingerprint !== fingerprint) return { ok: true, op: 'answer', state: 'mismatch' };
      if (row.answer_json !== '') return { ok: true, op: 'answer', state: 'answered', answer: String(row.answer_json) };
      const held = typeof row.owner === 'string' && Number(row.leased_at) >= at - WEB_CHAT_RESERVATION_TTL_MS;
      if (settling || held) return { ok: true, op: 'answer', state: 'pending' };
      this.db.run(`UPDATE web_chat_answers SET owner = ?, leased_at = ? WHERE ${keyed}`, owner, at, ...key);
      return { ok: true, op: 'answer', state: 'reserved', ...(typeof row.target === 'string' ? { target: row.target } : {}) };
    });
  }

  execute(request: WebChatRequest): WebChatResponse {
    return this.db.transaction(() => {
      const conversation = this.live(request.workspaceId, request.channelId);
      if (!conversation) return WEB_CHAT_REFUSED;
      switch (request.op) {
        case 'describe':
          return request.authority && !sameAuthority(request.authority, this.authority(conversation))
            ? fail('authority_changed')
            : { ok: true, conversation };
        case 'post':
          return this.post(conversation, request);
        case 'update':
          return this.change(conversation, request, 'cant_update_message', () => ({
            ...(request.text === undefined ? {} : { text: request.text }),
            ...(request.blocks === undefined ? {} : { blocks_json: JSON.stringify(request.blocks) }),
          }));
        case 'delete':
          return this.change(conversation, request, 'cant_delete_message', () => {
            deleteWebChatMessageFiles(this.db, conversation, request.ts);
            return {
              text: '', blocks_json: null, stream_chunks_json: null, stream_state: null, reactions_json: null,
              sender_name: null, sender_avatar: null, files_json: null, deleted_at: this.now(),
            };
          });
        case 'upload':
          if (request.viewerSlackUserId !== conversation.slackUserId || !/^[0-9a-f]{32}$/.test(request.uploadId)) return WEB_CHAT_REFUSED;
          if (!request.authority || !sameAuthority(request.authority, this.authority(conversation))) return fail('authority_changed');
          return keepWebChatFile(this.db, conversation, request, this.now());
        case 'stage_file':
          return keepWebChatFile(this.db, conversation, request, this.now());
        case 'append_stream':
          return this.change(conversation, request, 'cant_update_message', (message) => {
            if (message.stream?.state !== 'streaming') return 'message_not_in_streaming_state';
            return {
              text: message.text + request.text,
              stream_chunks_json: JSON.stringify([...message.stream.chunks, ...request.chunks]),
              ...(request.stop ? { stream_state: 'stopped' } : {}),
              ...(request.stop?.blocks ? { blocks_json: JSON.stringify(request.stop.blocks) } : {}),
            };
          });
        case 'react':
          return this.change(conversation, request, undefined, (message) => {
            const users = message.reactions.find(({ name }) => name === request.name)?.users ?? [];
            const reacted = users.includes(request.botUserId);
            if (reacted !== (request.remove === true)) return reacted ? 'already_reacted' : 'no_reaction';
            const next = request.remove ? users.filter((user) => user !== request.botUserId) : [...users, request.botUserId];
            const others = message.reactions.filter(({ name }) => name !== request.name);
            return {
              reactions_json: JSON.stringify(next.length > 0 ? [...others, { name: request.name, users: next }] : others),
            };
          });
        case 'set_status':
          return { ok: true, conversation: this.bump(conversation, { status_line_json: jsonOrNull(request.status) }) };
        case 'message': {
          const message = this.shown(conversation, request.ts);
          return message ? { ok: true, conversation, message } : fail('message_not_found');
        }
        case 'messages':
          return this.page(conversation, request);
        case 'issue_trigger':
          return { ok: true, conversation, triggerId: this.trigger(conversation) };
        case 'open_modal':
          return this.spend(conversation, request.triggerId) ?? this.modal(conversation, request.view);
        case 'push_modal': {
          const open = conversation.openModal;
          return this.spend(conversation, request.triggerId) ??
            (open && (request.claim === undefined || request.claim === open.claim?.id) ? this.modal(conversation, request.view) : fail('not_found'));
        }
        case 'update_modal':
        case 'close_modal':
        case 'claim_modal':
        case 'release_modal': {
          const open = conversation.openModal;
          const claim = 'claim' in request ? request.claim : undefined;
          if (request.viewId !== open?.id || (claim !== undefined && claim !== open.claim?.id)) return fail('not_found');
          if (request.op === 'release_modal') return this.hold(conversation, open, undefined);
          if (request.hash !== undefined && request.hash !== open.hash) return fail('hash_conflict');
          const held = claim === undefined && open.claim !== undefined && open.claim.until > this.now();
          if (held && request.op !== 'update_modal') return fail('modal_claimed');
          if (request.op === 'claim_modal') {
            const taken = { id: crypto.randomUUID(), until: this.now() + WEB_CHAT_RESERVATION_TTL_MS };
            return { ...this.hold(conversation, open, taken), triggerId: this.trigger(conversation) };
          }
          return request.op === 'update_modal'
            ? this.modal(conversation, request.view, open.id)
            : { ok: true, conversation: this.bump(conversation, { open_modal_json: null }) };
        }
        default:
          return WEB_CHAT_REFUSED;
      }
    });
  }

  private start(person: WebChatPerson, id: string, generation: number): WebChatConversation {
    if (!this.supported) throw new Error('This build starts no web conversation.');
    const at = this.now();
    const channelId = mintWebConversationId();
    this.db.run(
      `INSERT INTO web_chat_conversations
         (channel_id, workspace_id, id, generation, agent_id, membership_id, slack_user_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      channelId, person.workspaceId, id, generation, person.agentId, person.membershipId, person.slackUserId, at, at,
    );
    return this.live(person.workspaceId, channelId)!;
  }

  live(workspaceId: string, channelId: string): WebChatConversation | undefined {
    const row = this.db.get(
      `SELECT * FROM web_chat_conversations WHERE ${HERE} AND retired_at IS NULL`,
      workspaceId,
      channelId,
    );
    return row && conversationOf(row);
  }

  /** Counts one write: the conversation's next revision, with `patch` applied to its row. */
  private bump(conversation: WebChatConversation, patch: Patch = {}): WebChatConversation {
    const columns = { ...patch, revision: conversation.revision + 1, updated_at: this.now() };
    this.db.run(
      `UPDATE web_chat_conversations SET ${assignments(columns)} WHERE ${HERE}`,
      ...Object.values(columns),
      ...here(conversation),
    );
    return this.live(conversation.workspaceId, conversation.channelId)!;
  }

  /**
   * Slack-shaped, and after every `ts` the conversation holds, whatever the
   * clock says. Its seconds are padded to a fixed width, so the text order
   * every query uses is the numeric order for any clock.
   */
  private mintTs(conversation: WebChatConversation): string {
    const last = this.db.get(`SELECT MAX(ts) AS ts FROM web_chat_messages WHERE ${HERE}`, ...here(conversation))?.ts;
    const micros = Math.max(this.now() * 1_000, typeof last === 'string' ? microsOf(last) + 1 : 0);
    return `${String(Math.floor(micros / 1_000_000)).padStart(TS_SECONDS_WIDTH, '0')}.${String(micros % 1_000_000).padStart(6, '0')}`;
  }

  /** The person's own message sent with `clientMessageId`. */
  private sent(conversation: WebChatConversation, clientMessageId: string): WebChatMessage | undefined {
    const row = this.db.get(
      `SELECT * FROM web_chat_messages WHERE ${HERE} AND author = ? AND client_message_id = ?`,
      ...here(conversation),
      conversation.slackUserId,
      clientMessageId,
    );
    return row && messageOf(row);
  }

  private insert(conversation: WebChatConversation, columns: Patch, at?: string): WebChatResponse {
    const ts = at ?? this.mintTs(conversation);
    const next = this.bump(conversation, conversation.rootTs ? {} : { root_ts: ts });
    const row = {
      workspace_id: conversation.workspaceId,
      channel_id: conversation.channelId,
      ts,
      revision: next.revision,
      created_at: next.updatedAt,
      updated_at: next.updatedAt,
      ...columns,
    };
    this.db.run(
      `INSERT INTO web_chat_messages (${Object.keys(row).join(', ')}) VALUES (${Object.keys(row).map(() => '?').join(', ')})`,
      ...Object.values(row),
    );
    return { ok: true, conversation: next, message: this.stored(conversation, ts)! };
  }

  /** A reply joins its thread's root, whichever message of the thread it names. */
  private post(conversation: WebChatConversation, request: Extract<WebChatRequest, { op: 'post' }>): WebChatResponse {
    const earlier = request.clientMessageId === undefined ? undefined : this.db.get(
      `SELECT * FROM web_chat_messages WHERE ${HERE} AND author = ? AND client_message_id = ?`,
      ...here(conversation),
      request.botUserId,
      request.clientMessageId,
    );
    if (earlier) return { ok: true, conversation, message: messageOf(earlier) };
    if (request.ephemeralRecipient !== undefined && request.ephemeralRecipient !== conversation.slackUserId) {
      return fail('user_not_in_channel');
    }
    const parent = request.threadTs === undefined ? undefined : this.shown(conversation, request.threadTs);
    if (request.threadTs !== undefined && !parent) return fail('thread_not_found');
    const ts = this.mintTs(conversation);
    const files = request.fileIds ? shareWebChatFiles(this.db, conversation, request.fileIds, ts) : [];
    return this.insert(conversation, {
      ...(files.length > 0 ? { files_json: JSON.stringify(files) } : {}),
      author: request.botUserId,
      thread_ts: parent ? parent.threadTs ?? parent.ts : null,
      text: request.text,
      mrkdwn: request.mrkdwn === false ? 0 : null,
      blocks_json: request.blocks ? JSON.stringify(request.blocks) : null,
      sender_name: request.senderName ?? null,
      sender_avatar: request.senderAvatar ?? null,
      ephemeral_recipient: request.ephemeralRecipient ?? null,
      client_message_id: request.clientMessageId ?? null,
      ...(request.stream ? { stream_chunks_json: JSON.stringify(request.stream), stream_state: 'streaming' } : {}),
    }, ts);
  }

  /** Rewrites one visible message, or answers the error code `patch` returns. `notOwn` refuses another author's message. */
  private change(
    conversation: WebChatConversation,
    request: { ts: string; botUserId: string },
    notOwn: string | undefined,
    patch: (message: WebChatMessage) => Patch | string,
  ): WebChatResponse {
    const message = this.shown(conversation, request.ts);
    if (!message) return fail('message_not_found');
    if (notOwn && message.author !== request.botUserId) return fail(notOwn);
    const columns = patch(message);
    if (typeof columns === 'string') return fail(columns);
    const next = this.bump(conversation);
    const written = { ...columns, revision: next.revision, updated_at: next.updatedAt };
    this.db.run(
      `UPDATE web_chat_messages SET ${assignments(written)} WHERE ${HERE} AND ts = ?`,
      ...Object.values(written),
      ...here(conversation),
      request.ts,
    );
    return { ok: true, conversation: next, message: this.stored(conversation, request.ts)! };
  }

  private page(conversation: WebChatConversation, request: Extract<WebChatRequest, { op: 'messages' }>): WebChatResponse {
    const thread = request.threadTs;
    if (thread !== undefined && !this.shown(conversation, thread)) return fail('thread_not_found');
    const where = ['m.workspace_id = ? AND m.channel_id = ?', visible('m.')];
    const params: SqlParam[] = here(conversation);
    const bound = (sql: string, value: string | undefined) => {
      if (value === undefined) return;
      where.push(sql);
      params.push(value);
    };
    if (thread === undefined) where.push('m.thread_ts IS NULL');
    else {
      where.push('(m.ts = ? OR m.thread_ts = ?)');
      params.push(thread, thread);
    }
    bound(request.inclusive ? 'm.ts >= ?' : 'm.ts > ?', request.oldest);
    bound(request.inclusive ? 'm.ts <= ?' : 'm.ts < ?', request.latest);
    bound(thread === undefined ? 'm.ts < ?' : 'm.ts > ?', request.cursor);
    const limit = Math.min(Math.max(Math.trunc(request.limit) || 1, 1), MAX_PAGE);
    const replies =
      `FROM web_chat_messages r WHERE r.workspace_id = m.workspace_id AND r.channel_id = m.channel_id
         AND r.thread_ts = m.ts AND ${visible('r.')}`;
    const rows = this.db.all(
      `SELECT m.*, (SELECT COUNT(*) ${replies}) AS reply_count, (SELECT MAX(r.ts) ${replies}) AS latest_reply
       FROM web_chat_messages m WHERE ${where.join(' AND ')}
       ORDER BY m.ts ${thread === undefined ? 'DESC' : 'ASC'} LIMIT ?`,
      ...params,
      limit + 1,
    );
    const messages = rows.slice(0, limit).map(messageOf);
    return {
      ok: true,
      conversation,
      messages,
      ...(rows.length > limit ? { nextCursor: messages[messages.length - 1]!.ts } : {}),
    };
  }

  /** A trigger for one modal, kept until it is spent or expires. */
  private trigger(conversation: WebChatConversation): string {
    const at = this.now();
    const triggerId = `${conversation.channelId}.trigger.${crypto.randomUUID()}`;
    this.db.run(`DELETE FROM web_chat_triggers WHERE ${HERE} AND expires_at <= ?`, ...here(conversation), at);
    this.db.run(
      'INSERT INTO web_chat_triggers (workspace_id, channel_id, trigger_id, expires_at) VALUES (?, ?, ?, ?)',
      ...here(conversation), triggerId, at + WEB_CHAT_TRIGGER_TTL_MS,
    );
    return triggerId;
  }

  /** Sets or ends the open modal's claim. No reader sees a claim, so the revision stays. */
  private hold(conversation: WebChatConversation, { claim: _held, ...open }: WebChatModal, claim: WebChatModal['claim']): WebChatResponse & { ok: true } {
    const modal: WebChatModal = { ...open, ...(claim ? { claim } : {}) };
    this.db.run(`UPDATE web_chat_conversations SET open_modal_json = ? WHERE ${HERE}`, JSON.stringify(modal), ...here(conversation));
    return { ok: true, conversation: { ...conversation, openModal: modal }, modal };
  }

  /** Spends a trigger: undefined once, and Slack's refusal for one spent, expired, or never issued. */
  private spend(conversation: WebChatConversation, triggerId: string): Failure | undefined {
    const params = [...here(conversation), triggerId];
    const trigger = this.db.get(`SELECT expires_at FROM web_chat_triggers WHERE ${HERE} AND trigger_id = ?`, ...params);
    this.db.run(`DELETE FROM web_chat_triggers WHERE ${HERE} AND trigger_id = ?`, ...params);
    return trigger && Number(trigger.expires_at) > this.now() ? undefined : fail('expired_trigger_id');
  }

  /** Stores `view` as the conversation's open modal: the one `viewId` names, or a new one. */
  private modal(conversation: WebChatConversation, view: unknown, viewId?: string): WebChatResponse {
    const revision = conversation.revision + 1;
    const modal: WebChatModal = { id: viewId ?? `${conversation.channelId}.view.${revision}`, hash: String(revision), view };
    return { ok: true, conversation: this.bump(conversation, { open_modal_json: JSON.stringify(modal) }), modal };
  }

  private stored(conversation: WebChatConversation, ts: string, only = ''): WebChatMessage | undefined {
    const row = this.db.get(`SELECT * FROM web_chat_messages WHERE ${HERE} AND ts = ?${only}`, ...here(conversation), ts);
    return row && messageOf(row);
  }

  private shown(conversation: WebChatConversation, ts: string): WebChatMessage | undefined {
    return this.stored(conversation, ts, ` AND ${visible()}`);
  }
}

/** The part of a canonical admission the store reads: the turn it queues. */
export interface WebAdmittedTurn {
  turnJob?: {
    id?: string;
    turn: {
      workspaceId: string; channelId: string; userId: string; messageTs: string; threadTs: string;
      sessionThreadTs?: string; managementApprovalProposalId?: string;
    };
  };
}

const SLACK_TS = /^\d{10}\.\d{6}$/;
/** A person's client message id: the browser's Idempotency-Key, which also names the event claim. */
const CLIENT_MESSAGE_ID = /^[A-Za-z0-9._-]{1,128}$/;

function refuse(error: Extract<WebTurnAdmissionResponse<never>, { ok: false }>['error']) {
  return { ok: false as const, error };
}

export interface SqliteWebChatStore extends WebChatStore {
  close(): void;
}

/** Node's store, over the same state database file as the other stores. */
export class SqliteWebChatStore {
  constructor(path: string = resolveStateDbPath()) {
    const db = openStateDb(path);
    // The Proxy facade drops the `implements` check; this typed binding keeps it.
    const _conforms: WebChatStore = promisify(new WebChatStoreLogic(db), { close: () => db.close() });
    return _conforms as unknown as SqliteWebChatStore;
  }
}

function fail(error: string): Failure {
  return { ok: false, error };
}

function assignments(columns: Patch): string {
  return Object.keys(columns).map((column) => `${column} = ?`).join(', ');
}

function microsOf(ts: string): number {
  const [seconds, micros] = ts.split('.');
  return Number(seconds) * 1_000_000 + Number(micros);
}

function jsonOrNull(value: unknown): string | null {
  return value === null || value === undefined ? null : JSON.stringify(value);
}
