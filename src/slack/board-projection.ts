import { NamedError } from '../core-error.ts';
import { slackCode } from '../observability/error-facts.ts';
import type { WebClient } from '@slack/web-api';

import { BOARD_ANSWER_ACTION_ID, BOARD_ANSWER_VALUE_PATTERN, BOARD_BLOCK_ID_PREFIX } from '../board/slack-marker.ts';
import type {
  BoardActor,
  BoardOutboxDelivery,
  BoardOutboxRow,
  BoardQuestion,
  BoardSlackSpeaker,
  BoardStore,
  BoardTaskState,
  BoardTaskView,
} from '../board/types.ts';
import type { PlatformEnv } from '../config/state-backend.ts';
import { agentAppIsLive, type AgentSlackPresence } from '../config/types.ts';
import { redactCredentialLikeContent } from '../security/content-validation.ts';
import { agentSlackAppsHost, hostPostSpeaker } from './agent-apps/index.ts';
import { isTransientSlackApiError } from './credentials.ts';
import { slackPlatformErrorCode } from './errors.ts';
import {
  SlackInstallationUnavailableError,
  type SlackInstallationExecutionResolver,
  type SlackRunSpeaker,
} from './installation-execution.ts';
import type { SlackSpeaker } from './speaker.ts';
import { checkSlackBlocks } from './ui/block-kit-limits.ts';
import { clampDisplay, escapeMrkdwn, mrkdwn, plain } from './ui/text.ts';

/**
 * The Work Board's Slack projection: one plain Block Kit status card per
 * bound task, drawn from the task as it is at delivery and edited in place,
 * and one thread reply when the task completes. Every message carries a
 * `chickpea.board.v1.` block, which reads as the Work board's own text, never
 * an Agent's (thread-context.ts). The card is not a UI surface: it has no
 * buttons and no expiry. A question posts its own card in the thread, whose
 * Answer button opens a form host code answers (board-ask-modal.ts); a
 * question Slack never takes goes back to the task's holder.
 */

/** The deliveries one drain takes; the rest wait for the next. */
export const BOARD_DRAIN_BATCH = 20;
/** Tries before a post settles `failed`. A re-armed card starts again. */
export const BOARD_OUTBOX_MAX_ATTEMPTS = 8;
const RETRY_BASE_MS = 30_000;
const RETRY_MAX_MS = 60 * 60 * 1_000;
/** A section's text is at most 3,000 characters. */
const SECTION_TEXT = 2_900;
const TITLE_CHARS = 200;
const LINE_CHARS = 300;
const FALLBACK_TITLE_CHARS = 150;
const LABELS_SHOWN = 10;
/** Room for the question's heading line in its section. */
const QUESTION_TEXT = 2_700;
/** Room for an icon before a question's heading. */
const LEAD_ROOM = 24;
const ANSWER_PREVIEW = 1_500;
const SOMEONE = 'A Chickpea member';
const FAILURE_CODE = /^[a-z][a-z0-9_]{2,63}$/;

type MaybePromise<T> = T | Promise<T>;

/** The store calls a drain makes: the state store's own logic in the alarm, the Node store on Node. */
export type BoardOutboxPort = {
  [K in 'listDueOutbox' | 'recordOutboxDelivery' | 'recordOutboxRetry' | 'failAskPost']: (
    ...args: Parameters<BoardStore[K]>
  ) => MaybePromise<Awaited<ReturnType<BoardStore[K]>>>;
};

export interface BoardProjectionDeps {
  store: BoardOutboxPort;
  /** The installation's client, or an Agent app's own bot's for a run whose speaker is that bot. */
  resolveInstallation: SlackInstallationExecutionResolver;
  /** The Agent whose thread this is, when one owns it. */
  threadAgent(workspaceId: string, channelId: string, threadTs: string): Promise<string | undefined>;
  /** Which bot posts for `agentId` in `channelId` outside its runs (hostPostSpeaker). */
  postSpeaker(agentId: string, channelId: string): Promise<SlackSpeaker>;
  /** The bot user of the Agent's live app, undefined when its app is not live. */
  agentAppBot(agentId: string): Promise<string | undefined>;
  now?: () => number;
}

/** The speaker ports from the Agents' Slack presences: the Agent's own app only with the port on and its app live. */
export function boardSpeakerPorts(
  env: PlatformEnv | undefined,
  agentPresence: (agentId: string) => Promise<AgentSlackPresence | undefined>,
): Pick<BoardProjectionDeps, 'postSpeaker' | 'agentAppBot'> {
  return {
    postSpeaker: async (agentId, channelId) => agentSlackAppsHost()
      ? hostPostSpeaker({ env, agentId, presence: await agentPresence(agentId), channelId })
      : { kind: 'chickpea_as_agent' },
    agentAppBot: async (agentId) => {
      const presence = await agentPresence(agentId);
      return agentSlackAppsHost() && agentAppIsLive(presence) ? presence.app.botUserId : undefined;
    },
  };
}

/** The config reads a host drain makes: sync in the state store's alarm, async on Node. */
export interface BoardDrainConfig {
  getAgentThreadRoute(workspaceId: string, channelId: string, threadTs: string): MaybePromise<{ agentId: string } | undefined>;
  listAgents(): MaybePromise<ReadonlyArray<{ id: string; slackPresence?: AgentSlackPresence }>>;
}

/** A host's drain: its own store, resolver and config, as the alarm and the Node relay hold them. */
export function drainHostBoardOutbox(input: {
  store: BoardOutboxPort;
  resolveInstallation: SlackInstallationExecutionResolver;
  env: PlatformEnv | undefined;
  config: BoardDrainConfig;
}): Promise<BoardDrainResult> {
  const { config } = input;
  return drainBoardOutbox({
    store: input.store,
    resolveInstallation: input.resolveInstallation,
    threadAgent: async (workspaceId, channelId, threadTs) =>
      (await config.getAgentThreadRoute(workspaceId, channelId, threadTs))?.agentId,
    ...boardSpeakerPorts(input.env, async (agentId) => (await config.listAgents()).find(({ id }) => id === agentId)?.slackPresence),
  });
}

export interface BoardDrainResult {
  delivered: number;
  retried: number;
  failed: number;
}

/**
 * Delivers the posts due now, one at a time and in order, so a card that
 * opens a thread posts before a reply that needs it. Each delivery settles
 * only its own arming: a write that re-armed the card meanwhile leaves it
 * pending for the next drain, which draws the task as it is then.
 */
export async function drainBoardOutbox(deps: BoardProjectionDeps): Promise<BoardDrainResult> {
  const now = deps.now ?? Date.now;
  const result: BoardDrainResult = { delivered: 0, retried: 0, failed: 0 };
  // The batch's task views predate its own posts: a card's thread and bot carry to its task's later rows,
  // and a card that gave up tells its task's later rows no thread will open.
  const batch: Batch = { posted: new Map(), cardsClosed: new Set() };
  for (const delivery of await deps.store.listDueOutbox(now(), BOARD_DRAIN_BATCH)) {
    const outcome = await deliver(deps, delivery, now, batch);
    result[outcome] += 1;
  }
  return result;
}

/** What a delivery in this batch learned about its task's thread. */
interface Posted {
  threadTs: string;
  speaker: BoardSlackSpeaker;
}

/** What one drain's deliveries learned, by task ID. */
interface Batch {
  posted: Map<string, Posted>;
  /** Tasks whose card settled failed in this batch. */
  cardsClosed: Set<string>;
}

class BoardDeliveryRefusal extends NamedError {
  constructor(readonly code: string, readonly transient: boolean) {
    super(code);
  }
}

async function deliver(
  deps: BoardProjectionDeps,
  { row, task, cardClosed }: BoardOutboxDelivery,
  now: () => number,
  { posted, cardsClosed }: Batch,
): Promise<keyof BoardDrainResult> {
  try {
    const binding = task.slackBinding;
    const earlier = posted.get(task.id);
    const threadTs = binding?.threadTs || row.threadTs || earlier?.threadTs || undefined;
    if (row.kind !== 'card') {
      // The card opens a thread it has not posted yet; a reply waits for it, unless the card gave up.
      const cardGaveUp = cardClosed === true || cardsClosed.has(task.id);
      if (!threadTs) throw new BoardDeliveryRefusal(cardGaveUp ? 'card_not_posted' : 'thread_not_open', !cardGaveUp);
      // Retention emptied it: a late post with no text says nothing worth a notification.
      if (row.payload === undefined) throw new BoardDeliveryRefusal('payload_purged', false);
    }
    // A question posts only while the task still waits on it: one answered, expired or withdrawn meanwhile asks nobody.
    const question = row.kind === 'ask_post' ? openQuestion(task, row.payload) : undefined;
    if (row.kind === 'ask_post' && !question) throw new BoardDeliveryRefusal('question_not_open', false);
    const kept = binding?.speaker ?? earlier?.speaker;
    const { client, speaker } = await postingBot(deps, { ...row, threadTs: threadTs ?? '' }, kept);
    const message = row.kind === 'card'
      ? boardCardMessage(task)
      : question
        ? boardAskMessage(task, question, { is: 'open' })
        : boardCompletionMessage(task, row.payload ?? {});
    const check = checkSlackBlocks(message.blocks, { text: message.text });
    if (!check.ok) throw new BoardDeliveryRefusal('block_check', false);
    let postedMessageTs: string;
    if (row.kind === 'card' && binding?.cardMessageTs) {
      // The same bot edits its own card, silently: an edit notifies nobody.
      const response = await client.chat.update({ channel: row.channelId, ts: binding.cardMessageTs, ...message });
      if (response.ok === false) throw new BoardDeliveryRefusal(response.error ?? 'update_failed', false);
      postedMessageTs = binding.cardMessageTs;
    } else {
      const response = await client.chat.postMessage({
        channel: row.channelId,
        ...(threadTs ? { thread_ts: threadTs } : {}),
        ...message,
        // A crash between Slack's answer and the settle below never posts twice.
        client_msg_id: row.id,
        unfurl_links: false,
        unfurl_media: false,
      } as Parameters<WebClient['chat']['postMessage']>[0]);
      if (response.ok === false || typeof response.ts !== 'string') {
        throw new BoardDeliveryRefusal(response.error ?? 'post_failed', false);
      }
      postedMessageTs = response.ts;
    }
    await deps.store.recordOutboxDelivery({
      outboxId: row.id,
      revision: row.revision,
      at: now(),
      postedMessageTs,
      ...(kept ? {} : { speaker }),
    });
    posted.set(task.id, { threadTs: threadTs ?? postedMessageTs, speaker });
    return 'delivered';
  } catch (error) {
    const failure = failureOf(error);
    const terminal = !failure.transient || row.attempts + 1 >= BOARD_OUTBOX_MAX_ATTEMPTS;
    const at = now();
    // Slack's Retry-After may not be whole milliseconds; the store takes whole ones.
    const delay = Math.max(Math.ceil(failure.retryAfterMs ?? 0), Math.min(RETRY_BASE_MS * 2 ** row.attempts, RETRY_MAX_MS));
    console.warn('[chickpea] Work Board post not delivered', { kind: row.kind, code: slackCode(failure.code), terminal });
    if (row.kind === 'ask_post' && terminal) {
      // Nobody can answer a question Slack never showed: the task goes back to its holder, and its card redraws.
      await deps.store.failAskPost({ outboxId: row.id, at, failureCode: FAILURE_CODE.test(failure.code) ? failure.code : 'delivery_failed' });
      return 'failed';
    }
    const settled = await deps.store.recordOutboxRetry({ outboxId: row.id, revision: row.revision, at, nextAttemptAt: at + delay, terminal });
    if (row.kind === 'card' && terminal && settled === 1) cardsClosed.add(task.id);
    return terminal ? 'failed' : 'retried';
  }
}

/**
 * The bot a task's posts come from. The first post picks it: the Agent's
 * own app's bot where that Agent owns the thread and its bot is in the
 * Channel, Chickpea's bot otherwise. Every later post and edit uses the bot
 * the binding kept; an Agent app that is no longer live posts nothing, since
 * no other bot can edit its card.
 */
async function postingBot(
  deps: BoardProjectionDeps,
  row: BoardOutboxRow,
  kept: BoardSlackSpeaker | undefined,
): Promise<{ client: WebClient; speaker: BoardSlackSpeaker }> {
  if (kept?.kind === 'agent_app') {
    const botUserId = await deps.agentAppBot(kept.agentId);
    if (!botUserId) throw new BoardDeliveryRefusal('agent_app_unavailable', false);
    return { client: await client(deps, row, { agentId: kept.agentId, speaker: { kind: 'own_bot', botUserId } }), speaker: kept };
  }
  if (kept?.kind === 'installation') return { client: await client(deps, row), speaker: kept };
  const agentId = row.threadTs ? await deps.threadAgent(row.workspaceId, row.channelId, row.threadTs) : undefined;
  const speaker = agentId ? await deps.postSpeaker(agentId, row.channelId) : undefined;
  if (agentId && speaker?.kind === 'own_bot') {
    return { client: await client(deps, row, { agentId, speaker }), speaker: { kind: 'agent_app', agentId } };
  }
  return { client: await client(deps, row), speaker: { kind: 'installation' } };
}

async function client(deps: BoardProjectionDeps, row: BoardOutboxRow, run?: SlackRunSpeaker): Promise<WebClient> {
  const execution = await deps.resolveInstallation(row.workspaceId, run, row.channelId);
  if (execution.workspaceId !== row.workspaceId) throw new BoardDeliveryRefusal('workspace_mismatch', false);
  return execution.client;
}

/** Slack's code and whether waiting can change it; anything Slack never answered is worth another try. */
function failureOf(error: unknown): { code: string; transient: boolean; retryAfterMs?: number } {
  if (error instanceof BoardDeliveryRefusal) return { code: error.code, transient: error.transient };
  if (error instanceof SlackInstallationUnavailableError) {
    return { code: error.reasonCode, transient: error.retryable, ...(error.retryAfterMs ? { retryAfterMs: error.retryAfterMs } : {}) };
  }
  const code = slackPlatformErrorCode(error);
  if (code === undefined) return { code: 'delivery_failed', transient: true };
  const retryable = (error as { retryable?: unknown }).retryable === true;
  const retryAfterMs = (error as { retryAfterMs?: unknown }).retryAfterMs;
  return {
    code,
    transient: retryable || isTransientSlackApiError(code),
    ...(typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs) ? { retryAfterMs } : {}),
  };
}

// Rendering.

export interface BoardSlackMessage {
  text: string;
  blocks: Array<Record<string, unknown>>;
}

const STATE_LINES: Record<BoardTaskState, string> = {
  open: ':large_blue_circle: Open',
  claimed: ':hammer_and_wrench: In progress',
  needs_input: ':raising_hand: Waiting on an answer',
  done: ':white_check_mark: Done',
  cancelled: ':no_entry_sign: Cancelled',
  failed: ':x: Failed',
};

const STATE_WORDS: Record<BoardTaskState, string> = {
  open: 'open',
  claimed: 'in progress',
  needs_input: 'waiting on an answer',
  done: 'done',
  cancelled: 'cancelled',
  failed: 'failed',
};

/** The task's card as the task is now: title, state and who has it, progress, labels, and who created it. */
export function boardCardMessage(task: BoardTaskView): BoardSlackMessage {
  const id = `${BOARD_BLOCK_ID_PREFIX}card.${task.id}`;
  const title = shown(task.title, TITLE_CHARS);
  const state = task.effectiveState;
  const { lifecycle } = task;
  const held = (lifecycle.state === 'claimed' || lifecycle.state === 'needs_input') && state === lifecycle.state;
  const status = [STATE_LINES[state]];
  if (held) status.push(`${lifecycle.state === 'claimed' ? 'Claimed by' : 'Asked by'} ${actorName(lifecycle.claimedBy)}`);
  else if (state === 'open') status.push(task.blockedBy.length > 0 ? `Waits on ${task.blockedBy.length} other ${task.blockedBy.length === 1 ? 'task' : 'tasks'}` : 'Anyone here can claim it');
  if (lifecycle.state === 'done') status.push(`Completed by ${actorName(lifecycle.completedBy)}`);
  if (lifecycle.state === 'cancelled' || lifecycle.state === 'failed') status.push(`by ${actorName(lifecycle.closedBy)}`);
  const blocks: Array<Record<string, unknown>> = [
    { type: 'section', block_id: id, text: mrkdwn(`*${title}*\n${status.join(' · ')}`) },
  ];
  const progress = held ? lifecycle.progress : undefined;
  if (progress && progress.text) {
    const percent = progress.percent === undefined ? '' : ` (${progress.percent}%)`;
    blocks.push({ type: 'context', block_id: `${id}.progress`, elements: [mrkdwn(`Progress${percent}: ${shown(progress.text, LINE_CHARS)}`)] });
  }
  const labels = Object.entries(task.labels).slice(0, LABELS_SHOWN);
  if (labels.length > 0) {
    blocks.push({
      type: 'context',
      block_id: `${id}.labels`,
      // Cut before escaping, so a cut never lands inside an escape such as &amp;.
      elements: [mrkdwn(fitted(labels.map(([key, value]) => `${plainLine(key, 64)}: ${plainLine(value, 64)}`).join(' · '), LINE_CHARS * 2))],
    });
  }
  blocks.push({ type: 'context', block_id: `${id}.meta`, elements: [mrkdwn(`Work board task · created by ${actorName(task.createdBy)}`)] });
  return { text: `Work board task: ${shown(task.title, FALLBACK_TITLE_CHARS)} (${STATE_WORDS[state]})`, blocks };
}

/** The thread reply when a task completes: who completed it and its outcome, as it was then. */
export function boardCompletionMessage(task: BoardTaskView, payload: Readonly<Record<string, unknown>>): BoardSlackMessage {
  const id = `${BOARD_BLOCK_ID_PREFIX}complete.${task.id}`;
  const title = shown(task.title, TITLE_CHARS);
  const by = task.lifecycle.state === 'done' ? ` Completed by ${actorName(task.lifecycle.completedBy)}.` : '';
  const blocks: Array<Record<string, unknown>> = [
    { type: 'section', block_id: id, text: mrkdwn(`:white_check_mark: *${title}* is done.${by}`) },
  ];
  const outcome = typeof payload.outcome === 'string' && payload.outcome.trim() ? payload.outcome : undefined;
  if (outcome) blocks.push({ type: 'section', block_id: `${id}.outcome`, text: mrkdwn(fitted(outcome, SECTION_TEXT)) });
  return { text: `Done: ${shown(task.title, FALLBACK_TITLE_CHARS)}`, blocks };
}

/** The question an ask post asks, while its task still waits on exactly that one. */
function openQuestion(task: BoardTaskView, payload: Readonly<Record<string, unknown>> | undefined): BoardQuestion | undefined {
  const { lifecycle } = task;
  return lifecycle.state === 'needs_input' && task.effectiveState === 'needs_input' &&
    lifecycle.question.id === payload?.questionId && lifecycle.question.text
    ? lifecycle.question
    : undefined;
}

/** A question's card: open with its Answer button, answered, or closed without one. */
export type BoardAskState =
  | { readonly is: 'open' }
  | { readonly is: 'answered'; readonly by: BoardActor; readonly answer: string }
  | { readonly is: 'closed'; readonly why: BoardAskClosed };

/** Why a question takes no answer: its task closed, it expired, or it was answered or withdrawn elsewhere. */
export type BoardAskClosed = 'task_closed' | 'expired' | 'not_open';

const CLOSED_LINES: Record<BoardAskClosed, string> = {
  task_closed: 'This question is closed: its task is closed.',
  expired: 'This question expired without an answer.',
  not_open: 'This question is no longer open.',
};

/** What the Answer button carries: which task and which question, nothing a click could widen. */
export interface BoardAnswerRef {
  readonly taskId: string;
  readonly questionId: string;
}

export function boardAnswerValue(ref: BoardAnswerRef): string {
  return `${ref.taskId}:${ref.questionId}`;
}

export function parseBoardAnswerValue(value: string | null | undefined): BoardAnswerRef | undefined {
  const match = value ? BOARD_ANSWER_VALUE_PATTERN.exec(value) : null;
  return match ? { taskId: match[1]!, questionId: match[2]! } : undefined;
}

/**
 * A question's card in the task's thread: who asked, the question, and the
 * task it is for. Open, it has one Answer button; answered or closed, the
 * same message is edited to say so, without one.
 */
export function boardAskMessage(
  task: Pick<BoardTaskView, 'id' | 'title'>,
  question: Pick<BoardQuestion, 'id' | 'text' | 'askedBy'>,
  state: BoardAskState,
): BoardSlackMessage {
  const id = `${BOARD_BLOCK_ID_PREFIX}ask.${task.id}`;
  const icon = state.is === 'open' ? ':raising_hand:' : state.is === 'answered' ? ':white_check_mark:' : ':no_entry_sign:';
  const blocks: Array<Record<string, unknown>> = [
    { type: 'section', block_id: id, text: mrkdwn(boardQuestionText(`${icon} `, question)) },
  ];
  if (state.is === 'open') {
    blocks.push({
      type: 'actions',
      block_id: `${id}.actions`,
      elements: [{
        type: 'button',
        action_id: BOARD_ANSWER_ACTION_ID,
        text: plain('Answer', 75),
        style: 'primary',
        value: boardAnswerValue({ taskId: task.id, questionId: question.id }),
      }],
    });
  } else if (state.is === 'answered') {
    blocks.push({ type: 'section', block_id: `${id}.answer`, text: mrkdwn(`*Answered by ${actorName(state.by)}*\n${fitted(state.answer, ANSWER_PREVIEW)}`) });
  } else {
    blocks.push({ type: 'context', block_id: `${id}.status`, elements: [mrkdwn(CLOSED_LINES[state.why])] });
  }
  blocks.push({ type: 'context', block_id: `${id}.meta`, elements: [mrkdwn(`Work board task: ${shown(task.title, TITLE_CHARS)}`)] });
  const title = shown(task.title, FALLBACK_TITLE_CHARS);
  const text = state.is === 'open'
    ? `Question on ${title}: ${shown(question.text, FALLBACK_TITLE_CHARS)}`
    : state.is === 'answered' ? `Answered: question on ${title}` : `Closed: question on ${title}`;
  return { text, blocks };
}

/**
 * Who asked, then the question, within a section's room however long the
 * asker's name escapes to: the question gives way, never the cap. The room
 * leaves out `lead` (a card's icon, at most LEAD_ROOM), so the card and the
 * answer form show the same question.
 */
export function boardQuestionText(lead: string, question: Pick<BoardQuestion, 'text' | 'askedBy'>): string {
  const heading = `*Question from ${actorName(question.askedBy)}*`;
  const asked = question.text.trim()
    ? fitted(question.text, Math.min(QUESTION_TEXT, SECTION_TEXT - LEAD_ROOM - heading.length - 1))
    : '_The question is no longer stored._';
  return `${lead.slice(0, LEAD_ROOM)}${heading}\n${asked}`;
}

/** Who acted, by the verified name the board keeps; a session's own label only beside it. */
export function actorName(actor: BoardActor): string {
  switch (actor.kind) {
    case 'member':
      return shown(actor.holderLabel ? `${actor.label} (${actor.holderLabel})` : actor.label, 120);
    case 'external_client': {
      const name = actor.name ?? SOMEONE;
      return shown(actor.holderLabel && actor.holderLabel !== name ? `${name} (${actor.holderLabel})` : name, 120);
    }
    case 'agent':
    case 'system':
      return shown(actor.label, 120);
  }
}

/** One line of text a person or an Agent wrote: no credentials, no markup, no pings, within `most`. */
export function shown(text: string, most: number): string {
  return escapeMrkdwn(plainLine(text, most));
}

/** One line with no credentials, within `most`, not yet escaped. */
function plainLine(text: string, most: number): string {
  return clampDisplay(redactCredentialLikeContent(text), most);
}

/** Longer text with its line breaks, escaped, within `most` characters once escaped. */
export function fitted(text: string, most: number): string {
  let raw = redactCredentialLikeContent(text).trim();
  let escaped = escapeMrkdwn(raw);
  while (escaped.length > most && raw.length > 0) {
    raw = Array.from(raw).slice(0, Math.max(0, Math.floor(Array.from(raw).length * (most - 1) / escaped.length) - 1)).join('').trimEnd();
    escaped = `${escapeMrkdwn(raw)}…`;
  }
  return escaped;
}
