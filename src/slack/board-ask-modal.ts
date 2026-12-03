import type { WebClient } from '@slack/web-api';

import { BoardError, BoardStoreUpdatingError } from '../board/errors.ts';
import { isTerminal } from '../board/lifecycle.ts';
import { BOARD_ANSWER_CALLBACK_ID, isBoardAnswerAction } from '../board/slack-marker.ts';
import type { BoardActor, BoardMessage, BoardQuestion, BoardStore, BoardTaskId, BoardTaskView } from '../board/types.ts';
import { resolveStores, type AppStores, type PlatformEnv } from '../config/state-backend.ts';
import type { IdentityResolution, IdentityStore } from '../identity/types.ts';
import { redactCredentialLikeContent } from '../security/content-validation.ts';
import {
  boardAskMessage,
  boardQuestionText,
  fitted,
  parseBoardAnswerValue,
  shown,
  type BoardAnswerRef,
  type BoardAskClosed,
  type BoardAskState,
} from './board-projection.ts';
import type { GatewayInboundDelivery, GatewayInteractionReceipt } from './gateway/protocol.ts';
import { slackInteractionAckOf } from './interaction-ack.ts';
import type { SlackTransport } from './transport/types.ts';
import type { SlackUiAction, SlackUiViewSubmission } from './ui/interaction-payload.ts';
import { mrkdwn, plain } from './ui/text.ts';
import { classifySlackUserForAdmission } from './user-classification.ts';

/**
 * A Work Board question's Answer button and form, answered by host code the
 * way the Add key form is (key-form.ts), never by an Agent's turn: plain
 * replies in the thread still go to the thread's Agent.
 *
 * A click opens the form for an active member while the task still waits on
 * that exact question, asked by that exact message. Both the direct path and
 * the gateway's receipt decide it from stored state alone, since the
 * gateway's receipt cannot ask Slack anything. The form shows nothing the
 * message does not. The answer's write asks Slack first: the person must be a
 * full member of the workspace (no guest, bot or person from another
 * organization) and the Channel public, in this workspace only, and not
 * archived. A Slack that cannot say refuses.
 */

export const BOARD_ANSWER_BLOCK_ID = 'chickpea.ui.v1.board_answer.answer';
const ANSWER_INPUT = 'answer';
/** Slack's own cap on a text input; Slack refuses a longer one before it is sent. */
const ANSWER_INPUT_MAX = 3_000;
/** The board's cap on an answer, which removing a credential can lengthen. */
const STORED_ANSWER_MAX = 4_000;
const SOMEONE = 'A Chickpea member';
const TS = /^\d{1,16}\.\d{1,16}$/;
const ID = /^[A-Z0-9][A-Z0-9_]{1,63}$/;

/** What a refused click or answer tells the person, privately. */
type AnswerRefusal =
  | 'unavailable'
  | 'not_member'
  | BoardAskClosed
  | 'not_allowed'
  | 'not_public'
  | 'slack_unavailable'
  | 'updating'
  | 'failed'
  | 'not_opened'
  | 'blank';

const REFUSAL_TEXT: Record<AnswerRefusal, string> = {
  unavailable: 'This question can\'t be answered here anymore.',
  not_member: 'Only people in this workspace who use Chickpea can answer Work board questions.',
  task_closed: 'This task is closed, so the question no longer takes answers.',
  expired: 'This question expired without an answer.',
  not_open: 'This question was already answered or withdrawn.',
  not_allowed: 'Only full members of this workspace can answer Work board questions.',
  not_public: 'Work board questions can be answered only in public Channels, and this Channel is not public now.',
  slack_unavailable: 'Slack could not confirm this Channel right now, so your answer was not saved. Try again in a moment.',
  updating: 'The work board is updating, so your answer was not saved. Try again in a few minutes.',
  failed: 'Your answer was not saved. Try again in a moment.',
  not_opened: 'The answer form did not open. Press Answer again.',
  blank: 'Type an answer before you send it.',
};

/** Refusals where the person's typed answer is worth showing back to them, so they can send it again. */
const ANSWER_KEPT: ReadonlySet<AnswerRefusal> = new Set(['slack_unavailable', 'updating', 'failed']);
const CLOSED: ReadonlySet<AnswerRefusal> = new Set<AnswerRefusal>(['task_closed', 'expired', 'not_open']);

function emitBoardAnswer(outcome: 'opened' | 'answered' | 'refused', reason?: AnswerRefusal): void {
  console.info('[chickpea] slack_board_answer', { outcome, ...(reason ? { reason } : {}) });
}

// What a click or a form names, and what the stores say about it.

/**
 * The question's message: where the Answer button was pressed. A question is
 * always a reply in its task's thread, and Slack finds a reply only in that
 * thread.
 */
interface AskPlace {
  workspaceId: string;
  channelId: string;
  messageTs: string;
  threadTs: string;
}

/** The form's private_metadata: the question and its message, checked again on submit. */
interface FormMetadata extends BoardAnswerRef, AskPlace {}

interface Member {
  organizationId: string;
  membershipId: string;
  name: string;
}

interface Facts {
  member?: Member;
  task?: BoardTaskView;
  /** A store that could not say: nothing is decided from it, and an answer is given back. */
  unread?: 'updating' | 'failed';
}

type AskCheck =
  | { ok: true; task: BoardTaskView; question: BoardQuestion }
  | { ok: false; refusal: AnswerRefusal };

/** The question a click names, on the shared message it was pressed on; never a private copy. */
function clickOf(action: SlackUiAction): FormMetadata | undefined {
  if (!isBoardAnswerAction(action.actionId) || action.containerType !== 'message' || action.isEphemeral ||
      !action.channelId || !action.messageTs || !action.threadTs) return undefined;
  const ref = parseBoardAnswerValue(action.value);
  return ref && {
    ...ref, workspaceId: action.workspaceId, channelId: action.channelId, messageTs: action.messageTs, threadTs: action.threadTs,
  };
}

function encodeMetadata(metadata: FormMetadata): string {
  const { taskId, questionId, workspaceId, channelId, messageTs, threadTs } = metadata;
  return JSON.stringify({ taskId, questionId, workspaceId, channelId, messageTs, threadTs });
}

export function parseBoardAnswerMetadata(value: string): FormMetadata | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined;
  const { taskId, questionId, workspaceId, channelId, messageTs, threadTs } = parsed as Record<string, unknown>;
  const ref = typeof taskId === 'string' && typeof questionId === 'string'
    ? parseBoardAnswerValue(`${taskId}:${questionId}`)
    : undefined;
  if (!ref || typeof workspaceId !== 'string' || !ID.test(workspaceId) || typeof channelId !== 'string' ||
      !ID.test(channelId) || typeof messageTs !== 'string' || !TS.test(messageTs) || typeof threadTs !== 'string' ||
      !TS.test(threadTs)) return undefined;
  return { ...ref, workspaceId, channelId, messageTs, threadTs };
}

function memberOf(resolution: IdentityResolution | undefined, workspaceId: string, userId: string): Member | undefined {
  if (!resolution || resolution.membership.status !== 'active' ||
      resolution.binding.slackTeamId !== workspaceId || resolution.binding.slackUserId !== userId) return undefined;
  return {
    organizationId: resolution.membership.organizationId,
    membershipId: resolution.membership.id,
    name: resolution.user.displayName?.trim() || SOMEONE,
  };
}

/**
 * Whether this task waits on this question, asked by this message, in this
 * thread of this Channel of the member's organization. A question whose
 * message is not yet known, or is another, is not this one.
 */
function askOf(facts: Facts, ask: FormMetadata): AskCheck {
  const { member, task, unread } = facts;
  if (unread) return { ok: false, refusal: unread };
  if (!member) return { ok: false, refusal: 'not_member' };
  const binding = task?.slackBinding;
  if (!task || task.id !== ask.taskId || task.organizationId !== member.organizationId || task.scope.kind !== 'channel' ||
      task.sourceVisibility !== 'public' || task.scope.workspaceId !== ask.workspaceId || task.scope.channelId !== ask.channelId ||
      binding?.workspaceId !== ask.workspaceId || binding.channelId !== ask.channelId || binding.threadTs !== ask.threadTs) {
    return { ok: false, refusal: 'unavailable' };
  }
  const { lifecycle } = task;
  if (isTerminal(lifecycle.state)) return { ok: false, refusal: 'task_closed' };
  if (lifecycle.state !== 'needs_input' || lifecycle.question.id !== ask.questionId) return { ok: false, refusal: 'not_open' };
  if (lifecycle.question.askMessageTs !== ask.messageTs) return { ok: false, refusal: 'unavailable' };
  if (task.effectiveState !== 'needs_input') return { ok: false, refusal: 'expired' };
  return { ok: true, task, question: lifecycle.question };
}

/** The stores as the state Durable Object holds them in its receipt: synchronous. */
export interface BoardAnswerStoresNow {
  board: { getTask(organizationId: string, taskId: BoardTaskId, at: number): BoardTaskView | undefined };
  identity: { resolveSlackIdentity(slackTeamId: string, slackUserId: string): IdentityResolution | undefined };
}

export type BoardAnswerStores = {
  board: Pick<BoardStore, 'getTask'>;
  identity: Pick<IdentityStore, 'resolveSlackIdentity'>;
};

/** A store that cannot answer is no answer: the click or answer is refused, never let through, and never read as a no. */
function unreadFacts(error: unknown): Facts {
  return { unread: error instanceof BoardStoreUpdatingError ? 'updating' : 'failed' };
}

function readFactsNow(stores: BoardAnswerStoresNow, workspaceId: string, userId: string, taskId: string, now: number): Facts {
  try {
    const member = memberOf(stores.identity.resolveSlackIdentity(workspaceId, userId), workspaceId, userId);
    const task = member ? stores.board.getTask(member.organizationId, taskId as BoardTaskId, now) : undefined;
    return { ...(member ? { member } : {}), ...(task ? { task } : {}) };
  } catch (error) {
    return unreadFacts(error);
  }
}

async function readFacts(stores: BoardAnswerStores, workspaceId: string, userId: string, taskId: string, now: number): Promise<Facts> {
  try {
    const member = memberOf(await stores.identity.resolveSlackIdentity(workspaceId, userId), workspaceId, userId);
    const task = member ? await stores.board.getTask(member.organizationId, taskId as BoardTaskId, now) : undefined;
    return { ...(member ? { member } : {}), ...(task ? { task } : {}) };
  } catch (error) {
    return unreadFacts(error);
  }
}

// The form.

function answerForm(task: BoardTaskView, question: BoardQuestion, metadata: FormMetadata): Record<string, unknown> {
  return {
    type: 'modal',
    callback_id: BOARD_ANSWER_CALLBACK_ID,
    private_metadata: encodeMetadata(metadata),
    title: plain('Answer question', 24),
    submit: plain('Send answer', 24),
    close: plain('Cancel', 24),
    blocks: [
      { type: 'context', elements: [mrkdwn(`Work board task: ${shown(task.title, 200)}`)] },
      // As much of the question as its card shows, never more.
      { type: 'section', text: mrkdwn(boardQuestionText('', question)) },
      {
        type: 'input',
        block_id: BOARD_ANSWER_BLOCK_ID,
        label: plain('Your answer', 2_000),
        hint: plain('Your answer goes to the task with your name, and shows under the question in the thread.', 2_000),
        element: {
          type: 'plain_text_input',
          action_id: ANSWER_INPUT,
          multiline: true,
          max_length: ANSWER_INPUT_MAX,
          placeholder: plain('Type your answer', 150),
        },
      },
    ],
  };
}

function formFor(action: SlackUiAction, read: (click: FormMetadata) => Facts): Record<string, unknown> | undefined {
  const click = clickOf(action);
  if (!click) return undefined;
  const check = askOf(read(click), click);
  if (!check.ok) return undefined;
  emitBoardAnswer('opened');
  return answerForm(check.task, check.question, click);
}

/** The form a click opens, or undefined when the click is refused and goes on to say why. */
export async function boardAnswerFormForClick(
  action: SlackUiAction,
  stores: BoardAnswerStores,
  now = Date.now(),
): Promise<Record<string, unknown> | undefined> {
  const click = clickOf(action);
  if (!click) return undefined;
  const facts = await readFacts(stores, click.workspaceId, action.userId, click.taskId, now);
  return formFor(action, () => facts);
}

// The answer as typed: checked before the form closes.

type SubmissionReading =
  | { ok: true; metadata: FormMetadata; answer: string; member: Member; task: BoardTaskView; question: BoardQuestion }
  | { ok: false; refusal: AnswerRefusal; responseAction: Record<string, unknown>; metadata?: FormMetadata; facts?: Facts };

function typedAnswer(submission: SlackUiViewSubmission): string {
  const value = submission.state[BOARD_ANSWER_BLOCK_ID]?.[ANSWER_INPUT]?.value;
  return typeof value === 'string' ? value.trim() : '';
}

function readSubmission(submission: SlackUiViewSubmission, read: (metadata: FormMetadata) => Facts): SubmissionReading {
  const refuse = (refusal: AnswerRefusal, extra: { metadata?: FormMetadata; facts?: Facts } = {}): SubmissionReading => ({
    ok: false,
    refusal,
    responseAction: { response_action: 'errors', errors: { [BOARD_ANSWER_BLOCK_ID]: REFUSAL_TEXT[refusal] } },
    ...extra,
  });
  const metadata = parseBoardAnswerMetadata(submission.privateMetadata);
  if (!metadata || metadata.workspaceId !== submission.workspaceId) return refuse('unavailable');
  const answer = typedAnswer(submission);
  if (!answer) return refuse('blank', { metadata });
  const facts = read(metadata);
  const check = askOf(facts, metadata);
  if (!check.ok) return refuse(check.refusal, { metadata, facts });
  return { ok: true, metadata, answer, member: facts.member!, task: check.task, question: check.question };
}

async function readSubmissionFrom(
  submission: SlackUiViewSubmission,
  stores: BoardAnswerStores,
  now: number,
): Promise<SubmissionReading> {
  const metadata = parseBoardAnswerMetadata(submission.privateMetadata);
  const facts = metadata ? await readFacts(stores, metadata.workspaceId, submission.userId, metadata.taskId, now) : {};
  return readSubmission(submission, () => facts);
}

/**
 * The direct path's answer to Slack: a refusal keeps the form open with what
 * the person typed, when this response is still the one Slack gets. A valid
 * answer closes the form and is saved after the response.
 */
export async function answerBoardFormSubmission<C extends { stores: AppStores }>(
  submission: SlackUiViewSubmission,
  platformEnv: PlatformEnv | undefined,
  pendingContext: C | undefined | Promise<C | undefined>,
  admit: (context: C) => void,
): Promise<Response | undefined> {
  const [context, reading] = await Promise.all([
    pendingContext,
    readSubmissionFrom(submission, resolveStores(platformEnv), Date.now()),
  ]);
  const refusal = context ? reading : readSubmission({ ...submission, privateMetadata: '' }, () => ({}));
  const ack = slackInteractionAckOf(platformEnv);
  if (!refusal.ok && (!ack || ack.claim())) return Response.json(refusal.responseAction);
  if (context) admit(context);
  return undefined;
}

// The gateway's receipt: a click opens the form, a refused answer keeps it open.

export function boardAnswerReceiptNow(
  delivery: GatewayInboundDelivery,
  stores: BoardAnswerStoresNow,
  now = Date.now(),
): GatewayInteractionReceipt | undefined {
  if (delivery.kind === 'interaction.ui_action') {
    const view = formFor(delivery, (click) => readFactsNow(stores, click.workspaceId, delivery.userId, click.taskId, now));
    return view ? { outcome: 'accepted', interaction: { openView: view } } : undefined;
  }
  if (delivery.kind !== 'interaction.view_submission') return undefined;
  const reading = readSubmission(delivery, (metadata) => readFactsNow(stores, metadata.workspaceId, delivery.userId, metadata.taskId, now));
  return reading.ok ? undefined : { outcome: 'accepted', interaction: { responseAction: reading.responseAction } };
}

export async function boardAnswerReceipt(
  delivery: GatewayInboundDelivery,
  stores: BoardAnswerStores,
  now = Date.now(),
): Promise<GatewayInteractionReceipt | undefined> {
  if (delivery.kind === 'interaction.ui_action') {
    const view = await boardAnswerFormForClick(delivery, stores, now);
    return view ? { outcome: 'accepted', interaction: { openView: view } } : undefined;
  }
  if (delivery.kind !== 'interaction.view_submission') return undefined;
  const reading = await readSubmissionFrom(delivery, stores, now);
  return reading.ok ? undefined : { outcome: 'accepted', interaction: { responseAction: reading.responseAction } };
}

// After the response: a refused click is explained, and an answer is saved.

/** What a click or an answer needs after Slack's response: the stores, and the bot that posted the question. */
export interface BoardAnswerContext {
  stores: { board: Pick<BoardStore, 'getTask' | 'listMessages' | 'answerTask'>; identity: Pick<IdentityStore, 'resolveSlackIdentity'> };
  /** The bot the click or form came to: the one that posted the question, so the one that edits it. */
  client: Pick<WebClient, 'chat'>;
  transport: Pick<SlackTransport, 'lookupMember' | 'lookupChannel'>;
  botUserId?: string;
}

async function notify(
  context: BoardAnswerContext,
  input: { channelId: string; userId: string; threadTs: string | undefined; refusal: AnswerRefusal; answer?: string },
): Promise<void> {
  const kept = input.answer && ANSWER_KEPT.has(input.refusal)
    ? `\n\nYour answer, so you can send it again:\n${fitted(input.answer, 2_000).split('\n').map((line) => `> ${line}`).join('\n')}`
    : '';
  await context.client.chat.postEphemeral({
    channel: input.channelId,
    user: input.userId,
    text: `${REFUSAL_TEXT[input.refusal]}${kept}`,
    ...(input.threadTs ? { thread_ts: input.threadTs } : {}),
  }).catch(() => {
    console.warn('[chickpea] Work Board answer notice was not delivered');
  });
}

async function redraw(context: BoardAnswerContext, place: AskPlace, rendered: { text: string; blocks: Array<Record<string, unknown>> }): Promise<void> {
  await context.client.chat.update({ channel: place.channelId, ts: place.messageTs, ...rendered }).catch(() => {
    console.warn('[chickpea] Work Board question redraw failed');
  });
}

/**
 * A question that no longer takes answers loses its button: answered, with
 * who answered, when its timeline says so, or closed with why. Its text comes
 * from the timeline, where the question and its answer stay. Returns the
 * answer it found.
 */
async function redrawSettled(
  context: BoardAnswerContext,
  ask: FormMetadata,
  facts: Facts,
  why: BoardAskClosed,
): Promise<BoardMessage | undefined> {
  const { member, task } = facts;
  if (!member || !task || task.slackBinding?.channelId !== ask.channelId) return undefined;
  const messages: readonly BoardMessage[] = await context.stores.board.listMessages(member.organizationId, task.id, 200).catch(() => []);
  const about = (kind: BoardMessage['kind']) => messages.find((message) => message.kind === kind && message.data?.questionId === ask.questionId);
  const asked = about('question');
  // Only the question's own message, as the store kept it: a click on any other message changes nothing.
  if (!asked || task.lifecycle.state === 'needs_input' && task.lifecycle.question.id === ask.questionId &&
      task.lifecycle.question.askMessageTs !== ask.messageTs) return undefined;
  const answered = about('answer');
  const state: BoardAskState = answered?.text
    ? { is: 'answered', by: answered.author, answer: answered.text }
    : { is: 'closed', why };
  await redraw(context, ask, boardAskMessage(task, { id: ask.questionId, text: asked.text ?? '', askedBy: asked.author }, state));
  return answered;
}

function answeredBy(answer: BoardMessage | undefined, member: Member | undefined): boolean {
  return answer?.author.kind === 'member' && answer.author.membershipId === member?.membershipId;
}

/** A click that opened no form: the person hears why, and a question that takes no answers loses its button. */
export async function explainBoardAnswerClick(context: BoardAnswerContext, action: SlackUiAction): Promise<void> {
  const ask = clickOf(action);
  if (!ask) return;
  const facts = await readFacts(context.stores, ask.workspaceId, action.userId, ask.taskId, Date.now());
  const check = askOf(facts, ask);
  // An open question whose form did not open (Slack refused it, the gateway's receipt missed it, or a store could not
  // say) is pressed again.
  const refusal: AnswerRefusal = check.ok || facts.unread ? 'not_opened' : check.refusal;
  emitBoardAnswer('refused', refusal);
  if (CLOSED.has(refusal)) await redrawSettled(context, ask, facts, refusal as BoardAskClosed);
  await notify(context, {
    channelId: ask.channelId,
    userId: action.userId,
    threadTs: action.threadTs ?? facts.task?.slackBinding?.threadTs,
    refusal,
  });
}

/** Slack's word now: the person is a full member of the workspace, and the Channel public. */
async function slackAllows(
  context: BoardAnswerContext,
  ask: AskPlace,
  userId: string,
): Promise<'ok' | 'not_allowed' | 'not_public' | 'slack_unavailable'> {
  const [person, channel] = await Promise.all([
    context.transport.lookupMember(userId).catch(() => undefined),
    context.transport.lookupChannel(ask.channelId).catch(() => undefined),
  ]);
  if (!person || !channel) return 'slack_unavailable';
  if (classifySlackUserForAdmission({ ...person, teamId: person.teamId }, ask.workspaceId, context.botUserId ?? '') !== 'eligible_human') {
    return 'not_allowed';
  }
  // As the board's other doors read it: public, in this workspace only, not a group DM, not archived.
  return channel.id === ask.channelId && !channel.private && !channel.mpim && !channel.shared && !channel.archived
    ? 'ok'
    : 'not_public';
}

/** A board refusal from the write itself: someone else answered first, or the task moved on. */
function raceRefusal(error: unknown): AnswerRefusal {
  if (error instanceof BoardStoreUpdatingError) return 'updating';
  if (!(error instanceof BoardError)) return 'failed';
  switch (error.code) {
    case 'board_task_closed':
      return 'task_closed';
    case 'board_question_mismatch':
    case 'board_state_error':
      return 'not_open';
    case 'board_task_not_found':
      return 'unavailable';
    default:
      return 'failed';
  }
}

/**
 * Saves a submitted answer, after the form closed. Everything is checked
 * again, now with Slack too, and the answer is written as the verified
 * member with credentials removed. The same form sent twice writes once; a
 * second person's answer finds the question answered. The question's card
 * then shows the answer, and the task's card redraws from the write.
 */
export async function saveBoardAnswer(context: BoardAnswerContext, submission: SlackUiViewSubmission): Promise<void> {
  const reading = await readSubmissionFrom(submission, context.stores, Date.now());
  if (!reading.ok) {
    emitBoardAnswer('refused', reading.refusal);
    const { metadata, facts } = reading;
    if (!metadata) return;
    const answer = facts && CLOSED.has(reading.refusal)
      ? await redrawSettled(context, metadata, facts, reading.refusal as BoardAskClosed)
      : undefined;
    // A delivery retried after this person's answer was saved: their answer stands, and there is nothing to say.
    if (reading.refusal === 'not_open' && answeredBy(answer, facts?.member)) return;
    await notify(context, {
      channelId: metadata.channelId,
      userId: submission.userId,
      threadTs: metadata.threadTs,
      refusal: reading.refusal,
      answer: redactCredentialLikeContent(typedAnswer(submission)),
    });
    return;
  }
  const { metadata, member, task, question } = reading;
  const answer = redactCredentialLikeContent(reading.answer).slice(0, STORED_ANSWER_MAX);
  const refuse = (refusal: AnswerRefusal) => {
    emitBoardAnswer('refused', refusal);
    return notify(context, { channelId: metadata.channelId, userId: submission.userId, threadTs: metadata.threadTs, refusal, answer });
  };
  const allowed = await slackAllows(context, metadata, submission.userId);
  if (allowed !== 'ok') return refuse(allowed);
  const actor: BoardActor = { kind: 'member', membershipId: member.membershipId, label: member.name };
  try {
    await context.stores.board.answerTask({
      organizationId: member.organizationId,
      taskId: task.id,
      questionId: question.id,
      answer,
      actor,
      // One form's retries are one answer; another person's, or another form, is another answer.
      idempotencyKey: `slack-answer:${question.id}:${submission.viewId}`,
      // After Slack's word, which can take seconds.
      at: Date.now(),
    });
  } catch (error) {
    const refusal = raceRefusal(error);
    if (CLOSED.has(refusal)) {
      const facts = await readFacts(context.stores, metadata.workspaceId, submission.userId, metadata.taskId, Date.now());
      const settled = await redrawSettled(context, metadata, facts, refusal as BoardAskClosed);
      if (refusal === 'not_open' && answeredBy(settled, member)) return;
    }
    return refuse(refusal);
  }
  emitBoardAnswer('answered');
  await redraw(context, metadata, boardAskMessage(task, question, { is: 'answered', by: actor, answer }));
}
