import { NamedError } from '../core-error.ts';
import { ErrorCode, type KnownBlock, type WebClient } from '@slack/web-api';

import { isRecord } from '../security/content-validation.ts';
import {
  emitSemanticActivityTelemetry,
  semanticTelemetryForUpdate,
  type SemanticActivityTelemetrySink,
  type SemanticActivityTelemetrySurface,
} from '../activity/telemetry.ts';
import { DAILY_LIMIT_SCOPES, type DailyLimitAdmission, type DailyLimitScope } from '../config/platform-funding.ts';
import type { SlackInteractionProgress, TurnPullRequestProgress } from '../config/state-rpc.ts';
import {
  canonicalSlackReplyText,
  countOf,
  renderSlackMarkdownActionLink,
  renderSlackMessage,
  renderSlackReplyFooterBlock,
  slackActionLink,
  type SlackLiveAgentHandles,
  type SlackReplyFormat,
  type SlackReplyFooter,
} from './message-format.ts';
import {
  recordedSlackReplyText,
  renderSlackReplyPart,
  renderSlackReplyTable,
  slackClosingPresentation,
  slackReplyClosingExtras,
  type SlackClosingInput,
  slackReplyParts,
  type SlackReplyClosing,
} from './reply-continuations.ts';
import {
  slackLoadingMessages,
  slackStatusText,
  type SlackStatusUpdate,
} from './replies.ts';
import {
  reactionFallbacks,
  SEMANTIC_REACTIONS,
  type ReceiptReaction,
  type SemanticReaction,
} from './interaction-intent.ts';
import type { TurnMidRunReceipt } from './turn-job-types.ts';
import type {
  SlackAgentViewPresentation,
  SlackPresentationDeliveryObserver,
} from './agent-view-presentation.ts';
import type {
  SlackPresentationOwner,
  SlackPresentationActivityProjection,
  SlackPresentationPlanV3,
  SlackPresentationReceiptCertainty,
} from './run-presentations.ts';
import type { SlackNote } from './funding-refusal-reply.ts';
import { escapeMrkdwn, slackDateTime, utcDateTime } from './ui/text.ts';
import { slackClientMessageId } from './transport/message-id.ts';
import { SlackTransportError } from './transport/types.ts';
import { slackPlatformErrorCode } from './errors.ts';
import { MAX_GATEWAY_ARTIFACT_BYTES } from './gateway/protocol.ts';
import {
  isDeliverableArtifactReceipt,
  selectDeliverableArtifacts,
  type SlackArtifactReceipt,
} from './artifact-receipts.ts';
import { recordedArtifactFiles, type SlackPublicDelivery } from './public-context.ts';
import { isWebConversationId } from './web-conversation-id.ts';
import {
  createSlackFileTransport,
  resolveFileShares,
} from './file-transport.ts';

/** Static failure copy keeps raw provider errors out of Slack (scenario S15). */
export const PROVIDER_FAILURE_TEXT =
  'I reached the Slack thread, but the model provider call failed before completion. I did not expose provider error details in Slack.';

export const OPENAI_SUBSCRIPTION_RECONNECT_TEXT =
  'The ChatGPT subscription connection needs attention in Settings before this Agent can answer. I did not use OpenAI API-key billing as fallback.';

export const OPENAI_SUBSCRIPTION_QUOTA_TEXT =
  'The ChatGPT subscription quota could not serve this request. I did not switch to OpenAI API-key billing.';

export const CREDITS_EXHAUSTED_TEXT =
  "This workspace has used all of its plan's usage, so I can't continue. An Owner can add extra usage or change the plan in Chickpea.";

/**
 * The reply to a request refused for a daily limit. `slack` renders the time
 * in each reader's zone; `utc` writes it out where Slack does not format it.
 * The limit's day can end in the reader's afternoon, so the copy never says "today".
 */
export function dailyLimitText(
  { scope, resumesAt }: Pick<DailyLimitAdmission, 'scope' | 'resumesAt'>,
  time: 'slack' | 'utc' = 'slack',
): string {
  const resumes = time === 'slack' ? slackDateTime(resumesAt) : utcDateTime(resumesAt);
  return scope === 'workspace'
    ? `${DAILY_LIMIT_LEAD.workspace} Chickpea resumes ${resumes}, or an Owner can choose a plan to continue now.`
    : `${DAILY_LIMIT_LEAD.fleet} It resumes ${resumes}, or an Owner can choose a plan to continue now.`;
}

const DAILY_LIMIT_LEAD: Readonly<Record<DailyLimitScope, string>> = {
  workspace: 'This workspace has reached its daily trial limit.',
  fleet: 'Chickpea has paused trial usage for now.',
};

/** The scope of a daily limit's text, read back from a routine run's stored public error. */
export function dailyLimitScopeOfText(text: string | null): DailyLimitScope | undefined {
  return DAILY_LIMIT_SCOPES.find((scope) => text?.startsWith(DAILY_LIMIT_LEAD[scope]));
}

export const OPENAI_SUBSCRIPTION_POLICY_TEXT =
  'The connected ChatGPT subscription did not authorize this request. An administrator can review the Subscription status in Settings; I did not switch to OpenAI API-key billing.';

export const SANDBOX_UNAVAILABLE_FALLBACK_NOTICE =
  'Coding Sandbox was unavailable for this turn, so normal behavior was used without repository access.';

/** Unknown failures must not be misattributed to the model provider. */
export const AGENT_FAILURE_TEXT =
  'I reached the Slack thread, but the agent run failed before completion. I did not expose internal error details in Slack.';

/** The same failure in a web chat, whose reply is drawn in Admin and reaches no Slack thread. */
export const WEB_CHAT_AGENT_FAILURE_TEXT =
  'The agent run failed before completion. I did not expose internal error details in this chat.';

export function agentFailureTextIn(channelId: string): string {
  return isWebConversationId(channelId) ? WEB_CHAT_AGENT_FAILURE_TEXT : AGENT_FAILURE_TEXT;
}

/** Appended when legacy staged files cannot be attached to the final message. */
export const ARTIFACT_UNDELIVERED_NOTE =
  'Slack could not deliver the requested file attachment.';

export const DURABLE_RECOVERY_FAILURE_TEXT =
  "I couldn't finish this request after retrying. Please try again. If it keeps happening, ask a workspace admin to check Chickpea's Slack connection.";

/** The same notice in a web chat, where Slack carried nothing of the turn. */
export const WEB_CHAT_RECOVERY_FAILURE_TEXT =
  "I couldn't finish this request after retrying. Please try again. If it keeps happening, ask a workspace admin to check Chickpea.";

export function recoveryFailureTextIn(channelId: string): string {
  return isWebConversationId(channelId) ? WEB_CHAT_RECOVERY_FAILURE_TEXT : DURABLE_RECOVERY_FAILURE_TEXT;
}

/** Told privately to the person whose stop reached a run that had already finished (R22). */
export const STOP_ALREADY_FINISHED_TEXT =
  'This run had already finished, so there was nothing to stop.';

/** What a stopped run's one stop note says (R5, R6, R23). */
export interface SlackStopNoteFacts {
  /** The Slack user who stopped the run; the note names them. */
  stopperUserId: string;
  /** Messages posted before the stop that the Agent never read; none ran. */
  unread: number;
  /** Pull requests the run already opened (with the branch it pushed). */
  pullRequests: readonly TurnPullRequestProgress[];
  /** A coding job's stop could not be confirmed: it may still be winding down. */
  windingDown: boolean;
  /** Replies the Agent posted mid-run, from the run presentation (run-turn adds them). */
  repliesPosted?: number;
}

/**
 * The stop note: fixed copy naming who stopped the run, what had already
 * happened and was not undone, whether coding work may still be winding
 * down, and how many unread messages can be sent again. Nothing is claimed
 * that the host cannot see.
 */
export function slackStopNoteText(facts: SlackStopNoteFacts): string {
  const lines = [`Stopped by <@${facts.stopperUserId}>.`];
  const done: string[] = [];
  const seen = new Set<string>();
  for (const pullRequest of facts.pullRequests) {
    if (seen.has(pullRequest.url)) continue;
    seen.add(pullRequest.url);
    const link = renderSlackMarkdownActionLink(slackActionLink(
      pullRequest.url,
      `${pullRequest.repository}#${pullRequest.number}`,
    ));
    const branch = pullRequest.branch?.replace(/[`\s]/g, '');
    done.push(branch
      ? `Pushed branch \`${branch}\` and opened pull request ${link}.`
      : `Opened pull request ${link}.`);
  }
  const replies = facts.repliesPosted ?? 0;
  if (replies > 0) done.push(`Posted ${countOf(replies, 'reply', 'replies')} in this thread.`);
  if (done.length > 0) {
    lines.push('', 'Already done, not undone:', ...done.map((entry) => `- ${entry}`));
  }
  if (facts.windingDown) lines.push('', 'Coding work may still be winding down.');
  if (facts.unread > 0) {
    lines.push('', `${countOf(facts.unread, 'message was', 'messages were')} not read and can be sent again.`);
  }
  return lines.join('\n');
}

export interface SlackPresenterTarget {
  channelId: string;
  threadTs: string;
  agentName: string;
  agentAvatarUrl?: string;
  /** Frozen V3 authorship. Omitted preserves legacy target-derived persona behavior. */
  visibleOwner?: SlackPresentationOwner;
  agentId: string;
  modelLabel?: string | undefined;
  publicUrl?: string | undefined;
  userId?: string;
  workspaceId?: string;
  memoryFooterItems?: readonly string[];
  /** The reply is a model-key repair reply (see SlackReplyFooter.modelRepair). */
  modelRepair?: boolean;
}

export interface SlackArtifactInput {
  channel: string;
  threadTs?: string;
  bytes: Uint8Array;
  filename: string;
  title?: string;
}

export type SlackArtifactResult =
  | { uploaded: true }
  | { uploaded: false; reason: 'missing-scope' }
  | { uploaded: false; reason: 'too-large'; maxBytes: number };

export interface SlackReactionCoordinate {
  channelId: string;
  messageTs: string;
}

export interface SlackReactionReceipt {
  name: string;
  created: boolean;
}

export interface SlackDeliveryObserver {
  beforeDelivery(input: {
    method: string;
    approvedOutput: string;
    renderedPayload: string;
  }): Promise<string | undefined>;
  afterDelivery(input: {
    attemptId: string | undefined;
    outcome: 'delivered' | 'failed' | 'unknown';
    deliveryRef?: string;
    safeFailureCode?: string;
  }): Promise<void>;
}

/** The part of the Agent View presentation that final delivery drives. */
export type SlackPresenterAgentView = Pick<
  SlackAgentViewPresentation,
  | 'finalize'
  | 'markFallbackDelivered'
  | 'markFallbackDeliveryFailed'
  | 'markCanonicalFinalized'
  | 'frozenReplyParts'
  | 'planContinuations'
  | 'deliverContinuations'
> & Partial<Pick<SlackAgentViewPresentation, 'hasPresentation'>>;

export interface SlackPresenterOptions {
  deliverySafety?: 'legacy' | 'ledger';
  agentViewPresentation?: SlackPresenterAgentView;
  /** Agent handles this turn's reply may mention live (its teammates). */
  liveAgentHandles?: SlackLiveAgentHandles;
  /** Successful non-ephemeral final, for the ownership handoff ledger. */
  onPublicDelivery?: (input: SlackPublicDelivery) => void | Promise<void>;
  /** Observability only: Slack acknowledged the final's text. */
  timeline?: import('../observability/turn-timeline.ts').TurnTimeline;
  onAnswerVisible?: () => void;
  answerMarks?: import('./answer-marks.ts').AnswerMarks;
  /** Rehydrates the one V3 activity artifact after an isolate restart. */
  activityProjection?: SlackPresentationActivityProjection;
  /** A native write had an ambiguous receipt and therefore still needs clear. */
  activityMayBeVisible?: boolean;
  /** Installation-scoped durable budget shared by native semantic status writers. */
  activityStatusCoordinator?: {
    reserve(): Promise<{ outcome: 'reserved' | 'cooldown' | 'exhausted' }>;
    applyCooldown(retryAfterMs: number): Promise<unknown>;
  };
  /** Fixed-schema content-free observability; injectable for focused tests. */
  activityTelemetry?: SemanticActivityTelemetrySink;
  /**
   * Replaces the native status line and loading messages for one update, for
   * example a running coding task's elapsed time and step. Read at each
   * write, so a refresh of the same fact shows current values. Undefined (or
   * a throw) keeps the ordinary rendering.
   */
  statusDisplay?: (update: SlackStatusUpdate) =>
    { status: string; loadingMessages: string[] } | undefined;
}

export interface SlackActivityWrite {
  operationId: string;
  surface: 'message' | 'assistant_status';
  messageTs?: string;
}

export type SlackActivityReceiptCertainty = Exclude<
  SlackPresentationReceiptCertainty,
  'pending'
>;

export class PersistedSlackDeliveryError extends NamedError {
  constructor(
    readonly outcome: 'failed' | 'unknown',
    readonly safeFailureCode: string,
  ) {
    super(`Persisted Slack delivery ${outcome}.`);
  }
}

/**
 * Slack presentation over a `@slack/web-api` WebClient. This is the sole Slack
 * presentation path and owns the complete fallback ordering.
 *
 * Status policy: attempted per truthful stage but latched off after the first
 * rejection for the turn; a clear is only issued when a status was set.
 *
 * Final delivery: chat.startStream(markdown_text) -> chat.stopStream; on a
 * startStream rejection or missing recipient fields, fall back to a single
 * chat.postMessage with markdown blocks; a stopStream failure must NOT re-post
 * (scenario S18).
 */
export class WebClientPresenter {
  private statusFailed = false;
  private statusWasSet = false;
  private activityMessageTs: string | undefined;
  private lastActivityReceiptCertainty: SlackActivityReceiptCertainty = 'failed';

  constructor(
    private readonly client: WebClient,
    private readonly target: SlackPresenterTarget,
    private readonly deliveryObserver?: SlackDeliveryObserver,
    private readonly options: SlackPresenterOptions = {},
  ) {
    const projection = options.activityProjection;
    if (projection?.surface === 'message' && projection.state === 'visible') {
      this.activityMessageTs = projection.messageTs;
      this.statusWasSet = true;
    } else if (projection?.surface === 'assistant_status' && projection.state === 'visible') {
      this.statusWasSet = true;
    } else if (projection?.surface === 'assistant_status' &&
        projection.state === 'unavailable') {
      this.statusFailed = true;
      this.statusWasSet = options.activityMayBeVisible === true;
    } else if (projection?.surface === 'assistant_status' &&
        options.activityMayBeVisible === true) {
      this.statusWasSet = true;
    }
  }

  preferredActivitySurface(): 'message' | 'assistant_status' {
    const projection = this.options.activityProjection;
    if (projection && projection.surface !== 'unselected') return projection.surface;
    // Every new semantic projection is native. `message` can only be returned
    // above when durable state proves an existing legacy coordinate.
    return 'assistant_status';
  }

  /**
   * Present one owner-authored activity artifact. New activity is native-only;
   * a legacy message may only be updated when durable state already supplies
   * its exact coordinate. A failed native write never creates a message.
   */
  async setStatus(update: SlackStatusUpdate, durable?: SlackActivityWrite): Promise<boolean> {
    const startedAt = Date.now();
    this.lastActivityReceiptCertainty = 'failed';
    if (this.statusFailed) {
      this.emitTransport(
        activitySurface(this.activityMessageTs, durable),
        'latched_off',
        startedAt,
        update,
      );
      return false;
    }
    const chat = (this.client as unknown as {
      chat?: {
        update?: (input: Record<string, unknown>) => Promise<unknown>;
      };
    }).chat;
    if (durable?.surface === 'message' && durable.messageTs) {
      this.activityMessageTs = durable.messageTs;
      this.statusWasSet = true;
    }
    if (this.activityMessageTs) {
      if (typeof chat?.update !== 'function') {
        this.statusFailed = true;
        this.emitTransport('legacy_message', 'rejected', startedAt, update);
        return false;
      }
      try {
        await chat.update({
          channel: this.target.channelId,
          ts: this.activityMessageTs,
          text: update.text,
        });
        this.lastActivityReceiptCertainty = 'acknowledged';
        this.emitTransport('legacy_message', 'acknowledged', startedAt, update);
        return true;
      } catch (error) {
        // An existing visible activity must never gain a competing fallback.
        this.lastActivityReceiptCertainty = slackDeliveryFailureOutcome(error);
        this.statusFailed = true;
        this.emitTransport(
          'legacy_message',
          transportTelemetryOutcome(this.lastActivityReceiptCertainty),
          startedAt,
          update,
        );
        return false;
      }
    }
    if (durable?.surface === 'message') {
      this.emitTransport('legacy_message', 'rejected', startedAt, update);
      return false;
    }
    const reservation = await this.reserveNativeStatus();
    if (!reservation) {
      this.emitTransport('assistant_status', 'rejected', startedAt, update);
      return false;
    }
    const display = this.statusDisplay(update);
    try {
      this.options.timeline?.mark('openingStatusSent');
      await this.client.assistant.threads.setStatus({
        channel_id: this.target.channelId,
        thread_ts: this.target.threadTs,
        status: display?.status ?? slackStatusText(update),
        loading_messages: display?.loadingMessages ?? slackLoadingMessages(update),
        ...this.persona(),
      });
      this.options.timeline?.mark('openingStatusAck');
      this.statusWasSet = true;
      this.lastActivityReceiptCertainty = 'acknowledged';
      this.emitTransport('assistant_status', 'acknowledged', startedAt, update);
      return true;
    } catch (error) {
      // Latch off further custom-status attempts for this turn.
      this.lastActivityReceiptCertainty = slackDeliveryFailureOutcome(error);
      this.statusFailed = true;
      if (this.lastActivityReceiptCertainty === 'unknown') this.statusWasSet = true;
      this.emitTransport(
        'assistant_status',
        transportTelemetryOutcome(this.lastActivityReceiptCertainty),
        startedAt,
        update,
      );
      const retryAfterMs = slackRateRetryAfterMs(error);
      if (retryAfterMs !== undefined) {
        emitSemanticActivityTelemetry({
          event: 'activity.rate',
          outcome: 'cooldown',
          durationMs: retryAfterMs,
        }, this.options.activityTelemetry ?? console);
        await this.options.activityStatusCoordinator?.applyCooldown(
          retryAfterMs,
        ).catch(() => undefined);
      }
      return false;
    }
  }

  private statusDisplay(
    update: SlackStatusUpdate,
  ): { status: string; loadingMessages: string[] } | undefined {
    try {
      const display = this.options.statusDisplay?.(update);
      if (!display || !display.status || display.loadingMessages.length < 1 ||
          display.loadingMessages.length > 10) return undefined;
      return display;
    } catch {
      return undefined;
    }
  }

  private async reserveNativeStatus(): Promise<boolean> {
    const coordinator = this.options.activityStatusCoordinator;
    if (!coordinator) return true;
    try {
      const result = await coordinator.reserve();
      emitSemanticActivityTelemetry({
        event: 'activity.rate',
        outcome: result.outcome,
      }, this.options.activityTelemetry ?? console);
      return result.outcome === 'reserved';
    } catch {
      // Coordination is part of the cosmetic transport. A state failure must
      // not bypass the shared budget or interfere with final delivery.
      emitSemanticActivityTelemetry({
        event: 'activity.rate',
        outcome: 'unavailable',
      }, this.options.activityTelemetry ?? console);
      return false;
    }
  }

  /** A native assistant status was (or may have been) set and not cleared. */
  assistantStatusVisible(): boolean {
    return this.statusWasSet && !this.activityMessageTs;
  }

  activityReceiptCertainty(): SlackActivityReceiptCertainty {
    return this.lastActivityReceiptCertainty;
  }

  activityReceipt(): {
    certainty: SlackActivityReceiptCertainty;
    messageTs?: string;
    unavailable?: boolean;
  } {
    return {
      certainty: this.lastActivityReceiptCertainty,
      ...(this.activityMessageTs ? { messageTs: this.activityMessageTs } : {}),
      ...(this.statusFailed && !this.activityMessageTs ? { unavailable: true } : {}),
    };
  }

  /** Clear the Assistant thread status, but only if one was ever set. */
  async clearStatus(late = false): Promise<SlackActivityReceiptCertainty> {
    const startedAt = Date.now();
    if (!this.statusWasSet) {
      this.emitClear(activitySurface(this.activityMessageTs), 'skipped', late, startedAt);
      return 'acknowledged';
    }
    if (this.activityMessageTs) {
      try {
        await this.client.chat.delete({
          channel: this.target.channelId,
          ts: this.activityMessageTs,
        });
        this.activityMessageTs = undefined;
        this.statusWasSet = false;
        this.emitClear('legacy_message', 'acknowledged', late, startedAt);
        return 'acknowledged';
      } catch (error) {
        if (slackPlatformErrorCode(error) === 'message_not_found') {
          this.activityMessageTs = undefined;
          this.statusWasSet = false;
          this.emitClear('legacy_message', 'acknowledged', late, startedAt);
          return 'acknowledged';
        }
        const certainty = slackDeliveryFailureOutcome(error);
        this.emitClear(
          'legacy_message',
          clearTelemetryOutcome(certainty),
          late,
          startedAt,
        );
        return certainty;
      }
    }
    try {
      await this.client.assistant.threads.setStatus({
        channel_id: this.target.channelId,
        thread_ts: this.target.threadTs,
        status: '',
      });
      this.statusWasSet = false;
      this.emitClear('assistant_status', 'acknowledged', late, startedAt);
      return 'acknowledged';
    } catch (error) {
      const certainty = slackDeliveryFailureOutcome(error);
      this.emitClear(
        'assistant_status',
        clearTelemetryOutcome(certainty),
        late,
        startedAt,
      );
      return certainty;
    }
  }

  private emitTransport(
    surface: SemanticActivityTelemetrySurface,
    outcome: 'acknowledged' | 'rejected' | 'ambiguous' | 'latched_off',
    startedAt: number,
    update: SlackStatusUpdate,
  ): void {
    emitSemanticActivityTelemetry({
      event: 'activity.transport',
      surface,
      outcome,
      ...semanticTelemetryForUpdate(update),
      durationMs: Date.now() - startedAt,
    }, this.options.activityTelemetry ?? console);
  }

  private emitClear(
    surface: SemanticActivityTelemetrySurface,
    outcome: 'acknowledged' | 'rejected' | 'ambiguous' | 'skipped',
    late: boolean,
    startedAt: number,
  ): void {
    emitSemanticActivityTelemetry({
      event: 'activity.clear',
      surface,
      outcome,
      late,
      durationMs: Date.now() - startedAt,
    }, this.options.activityTelemetry ?? console);
  }

  /** Best-effort work acknowledgment. The receipt records whether this run
   * created the reaction so terminal cleanup never removes a pre-existing eye. */
  async addSemanticReaction(
    reaction: SemanticReaction | ReceiptReaction,
    coordinate: SlackReactionCoordinate,
  ): Promise<SlackReactionReceipt> {
    return addReactionChain(this.client, reactionFallbacks(reaction), coordinate);
  }

  /**
   * Post one host-owned interactive surface as its own message in the reply
   * thread, under the same sender as the answer. Returns its timestamp.
   */
  async postSurfaceMessage(rendered: { text: string; blocks: unknown[] }): Promise<string | undefined> {
    const posted = await this.client.chat.postMessage({
      channel: this.target.channelId,
      thread_ts: this.target.threadTs,
      text: rendered.text,
      blocks: rendered.blocks,
      unfurl_links: false,
      unfurl_media: false,
      ...this.persona(),
    } as unknown as Parameters<WebClient['chat']['postMessage']>[0]);
    return typeof posted.ts === 'string' && posted.ts ? posted.ts : undefined;
  }

  /**
   * A reply the Agent wrote mid-run (KTD14): one threaded message under the
   * same sender as the final, with no footer or files. It mentions no
   * teammate Agent live, so it never starts an ask.
   */
  async postMidRunReply(text: string): Promise<void> {
    await this.client.chat.postMessage({
      channel: this.target.channelId,
      thread_ts: this.target.threadTs,
      ...renderSlackMessage(text, 'markdown'),
      unfurl_links: false,
      unfurl_media: false,
      ...this.persona(),
    } as unknown as Parameters<WebClient['chat']['postMessage']>[0]);
  }

  /** Redraw a surface message from stored state; the sender is kept by Slack. */
  async updateSurfaceMessage(
    messageTs: string,
    rendered: { text: string; blocks: unknown[] },
  ): Promise<void> {
    await this.client.chat.update({
      channel: this.target.channelId,
      ts: messageTs,
      text: rendered.text,
      blocks: rendered.blocks,
    } as unknown as Parameters<WebClient['chat']['update']>[0]);
  }

  async removeReaction(name: string, coordinate: SlackReactionCoordinate): Promise<void> {
    await removeSlackReaction(this.client, name, coordinate);
  }

  /** Canonical reaction-only delivery. The whole fallback chain is persisted
   * before the first Slack write so recovery never needs model reclassification. */
  async deliverReaction(
    reaction: SemanticReaction,
    coordinate: SlackReactionCoordinate,
  ): Promise<SlackReactionReceipt> {
    const names = reactionFallbacks(reaction);
    const payload = {
      method: 'slack_reaction_add' as const,
      semantic: reaction,
      names,
      channel: coordinate.channelId,
      timestamp: coordinate.messageTs,
      threadTs: this.target.threadTs,
      fallbackText: reactionTextEquivalent(reaction),
    };
    const attemptId = await this.observeBeforeDelivery({
      method: payload.method,
      approvedOutput: reaction,
      renderedPayload: JSON.stringify(payload),
    });
    try {
      let receipt: SlackReactionReceipt;
      try {
        receipt = await addReactionChain(this.client, names, coordinate);
      } catch (error) {
        if (slackDeliveryFailureOutcome(error) !== 'failed') throw error;
        const posted = await this.client.chat.postMessage({
          channel: this.target.channelId,
          thread_ts: this.target.threadTs,
          text: payload.fallbackText,
          ...this.persona(),
        });
        await this.observeAfterDelivery({
          attemptId,
          outcome: 'delivered',
          deliveryRef: slackDeliveryRef(this.target.channelId, posted.ts),
        });
        return { name: 'text_fallback', created: false };
      }
      await this.observeAfterDelivery({
        attemptId,
        outcome: 'delivered',
        deliveryRef: `slack:${coordinate.channelId}:${coordinate.messageTs}:reaction:${receipt.name}`,
      });
      return receipt;
    } catch (error) {
      const outcome = this.deliveryOutcome(error);
      await this.observeAfterDelivery({
        attemptId,
        outcome,
        safeFailureCode: outcome === 'failed'
          ? 'slack_reaction_failed'
          : 'slack_reaction_unknown',
      });
      throw error;
    }
  }

  /** One accessible, non-ephemeral checklist. Returns its coordinate only
   * after Slack confirms the post; unknown outcomes are deliberately not retried. */
  async postWorkChecklist(checklist: readonly string[]): Promise<string | undefined> {
    const rendered = renderWorkChecklist(checklist, false);
    const response = await this.client.chat.postMessage({
      channel: this.target.channelId,
      thread_ts: this.target.threadTs,
      text: rendered.text,
      blocks: rendered.blocks,
      ...this.persona(),
    });
    return typeof response.ts === 'string' && response.ts ? response.ts : undefined;
  }

  async updateWorkChecklist(
    messageTs: string,
    checklist: readonly string[],
    complete: boolean | 'failed',
  ): Promise<void> {
    const rendered = renderWorkChecklist(checklist, complete);
    await this.client.chat.update({
      channel: this.target.channelId,
      ts: messageTs,
      text: rendered.text,
      blocks: rendered.blocks,
    });
  }

  async deleteWorkChecklist(messageTs: string): Promise<void> {
    await this.client.chat.delete({
      channel: this.target.channelId,
      ts: messageTs,
    });
  }

  /** Message-based parity renderer for surfaces where native task details are insufficient. */
  async postMilestonePlan(plan: SlackPresentationPlanV3): Promise<string | undefined> {
    const rendered = renderMilestonePlan(plan);
    if (!rendered) return undefined;
    const response = await this.client.chat.postMessage({
      channel: this.target.channelId,
      thread_ts: this.target.threadTs,
      text: rendered.text,
      blocks: rendered.blocks,
      ...this.persona(),
    });
    return typeof response.ts === 'string' && response.ts ? response.ts : undefined;
  }

  async updateMilestonePlan(messageTs: string, plan: SlackPresentationPlanV3): Promise<void> {
    const rendered = renderMilestonePlan(plan);
    if (!rendered) return;
    await this.client.chat.update({
      channel: this.target.channelId,
      ts: messageTs,
      text: rendered.text,
      blocks: rendered.blocks,
    });
  }

  /**
   * Attach a workspace artifact to its bound Slack thread. Slack's v2 upload
   * helper performs the external-upload sequence over the same patched fetch
   * used by the rest of this client.
   */
  async postArtifact(input: SlackArtifactInput): Promise<SlackArtifactResult> {
    try {
      const file = {
        file: Buffer.from(input.bytes.buffer, input.bytes.byteOffset, input.bytes.byteLength),
        filename: input.filename,
        ...(input.title === undefined ? {} : { title: input.title }),
      };
      // File uploads use the app identity; chat persona fields are not part of
      // this API and are rejected by the shared gateway's upload contract.
      await this.client.files.uploadV2(input.threadTs
        ? { ...file, channel_id: input.channel, thread_ts: input.threadTs }
        : { ...file, channel_id: input.channel });
      return { uploaded: true };
    } catch (err) {
      if (err instanceof SlackTransportError && err.code === 'gateway_request_too_large') {
        return { uploaded: false, reason: 'too-large', maxBytes: MAX_GATEWAY_ARTIFACT_BYTES };
      }
      if (isMissingFilesScopeError(err)) {
        return { uploaded: false, reason: 'missing-scope' };
      }
      throw err;
    }
  }

  /**
   * Deliver the final answer. Streams when possible; otherwise falls back to a
   * single markdown/plain chat.postMessage. A stopStream failure is swallowed so
   * the final is never duplicated (S18). Throws only when BOTH the stream and
   * the fallback post fail, so the caller can release its claim for a retry.
   *
   * Privately completed files for this destination travel in one ordinary
   * Agent-authored post with their Slack permalinks and explicit unfurls. Legacy
   * staged receipts add one undelivered note; final delivery never completes an
   * upload. Posting uses the same durable envelope and failure handling as text.
   *
   * An answer longer than one Slack message continues in up to three follow-up
   * messages. The final holds the first part without a footer; the last
   * follow-up carries the table, files, and footer. Follow-ups never make an
   * acknowledged final retry: they post after it and durable repair owns them.
   */
  async deliverFinal(
    text: string,
    format: SlackReplyFormat,
    terminalTaskStatus: 'complete' | 'error' = 'complete',
    tablePresentation?: SlackClosingInput,
    artifacts?: readonly SlackArtifactReceipt[],
    /**
     * `stopped`: `text` is a stopped run's note (KTD3). Posted like any final,
     * as the thread's Agent with its footer; a durable presentation seals an
     * open stream with it instead (SlackAgentViewPresentation.finalize).
     */
    ending?: { stopped?: boolean },
  ): Promise<void> {
    const footer = this.replyFooter();
    const approvedText = canonicalSlackReplyText(text, format, this.options.liveAgentHandles);
    let displayText = approvedText;
    const files = selectDeliverableArtifacts(artifacts, {
      workspaceId: this.target.workspaceId,
      agentId: this.target.agentId,
      channelId: this.target.channelId,
      threadTs: this.target.threadTs,
    });
    if ((artifacts?.length ?? 0) > files.length) {
      throw new Error('Staged files do not match the final destination.');
    }

    let forcePostFallback = files.length > 0;
    let fallbackOperationId: string | undefined;
    // A Run whose durable presentation is gone cannot own its final; the
    // answer is delivered once without it instead of failing every attempt.
    const configured = this.options.agentViewPresentation;
    const agentView = configured && await configured.hasPresentation?.() === false
      ? undefined
      : configured;
    if (agentView) {
      const observer: SlackPresentationDeliveryObserver = {
        before: (input) => this.observeBeforeDelivery(input),
        after: (input) => this.observeAfterDelivery(input),
      };
      const result = await agentView.finalize(
        text,
        format,
        terminalTaskStatus,
        observer,
        tablePresentation,
        files,
        ending?.stopped ? { stopped: true } : undefined,
      );
      if (result.handled) {
        // With files, only a replay is handled here: it records what the
        // first delivery did.
        if (result.messageTs) {
          const { components } = slackClosingPresentation(tablePresentation);
          await this.notifyPublicDelivery(
            result.messageTs, result.text ?? displayText,
            result.closes
              ? { ...(components ? { components } : {}), files: files.filter(isDeliverableArtifactReceipt) }
              : undefined,
          );
        }
        await this.deliverDurableContinuations(agentView);
        return;
      }
      forcePostFallback ||= result.fallbackPresentation;
      fallbackOperationId = result.operationId;
    }

    const completedFiles = files.filter(isDeliverableArtifactReceipt);
    if (completedFiles.length < files.length) {
      displayText = `${ARTIFACT_UNDELIVERED_NOTE}\n\n${displayText}`;
    }
    // The last part closes the reply. A V3 presentation freezes the follow-ups
    // before the final so repair can finish them; other surfaces post them
    // directly after the final. A plan frozen for a stream keeps its own
    // split, so a final posted fresh instead ends where its follow-ups begin.
    const parts = await agentView?.frozenReplyParts(displayText, format) ??
      slackReplyParts(displayText, format);
    const first = parts[0]!;
    const renderedTable = renderSlackReplyTable(tablePresentation, parts.at(-1)!);
    const closing = {
      footer,
      ...slackReplyClosingExtras(renderedTable),
      ...(completedFiles.length > 0 ? { files: completedFiles } : {}),
    };
    const continuations = parts.slice(1);
    const durable = agentView
      ? await agentView.planContinuations(parts, renderedTable, completedFiles)
      : false;

    if (!forcePostFallback && this.target.userId && this.target.workspaceId) {
      const startPayload = {
        channel: this.target.channelId,
        thread_ts: this.target.threadTs,
        recipient_user_id: this.target.userId,
        recipient_team_id: this.target.workspaceId,
        markdown_text: first,
        ...this.persona(),
      } as unknown as Parameters<WebClient['chat']['startStream']>[0];
      const stopBlocks = continuations.length > 0
        ? []
        : [
            ...((renderedTable?.blocks ?? []) as KnownBlock[]),
            renderSlackReplyFooterBlock(footer),
          ];
      const stop = stopBlocks.length > 0 ? { blocks: stopBlocks } : {};
      const attemptId = await this.observeBeforeDelivery({
        method: 'slack_chat_stream',
        approvedOutput: approvedText,
        renderedPayload: JSON.stringify({
          method: 'slack_chat_stream',
          start: startPayload,
          stop,
        }),
      });
      let started: Awaited<ReturnType<WebClient['chat']['startStream']>>;
      try {
        this.options.answerMarks?.send();
        started = await this.client.chat.startStream(startPayload);
        this.options.answerMarks?.ack();
      } catch (error) {
        const outcome = this.deliveryOutcome(error);
        await this.observeAfterDelivery({
          attemptId,
          outcome,
          safeFailureCode: outcome === 'failed'
            ? 'slack_stream_not_started'
            : 'slack_stream_start_unknown',
        });
        if (outcome === 'unknown') throw error;
        // A confirmed start rejection may use the documented post fallback.
        started = undefined as never;
      }
      if (started) {
        this.observeAnswerVisible();
        try {
          await this.client.chat.stopStream({
            channel: this.target.channelId,
            ts: started.ts as string,
            ...stop,
          });
        } catch (error) {
          // A stopStream failure must not trigger a duplicate final (S18).
          await this.observeAfterDelivery({
            attemptId,
            outcome: 'unknown',
            safeFailureCode: 'slack_stream_finalize_unknown',
          });
          if (this.options.deliverySafety === 'ledger') throw error;
          return;
        }
        await this.observeAfterDelivery({
          attemptId,
          outcome: 'delivered',
          deliveryRef: slackDeliveryRef(this.target.channelId, started.ts),
        });
        await this.notifyPublicDelivery(
          String(started.ts), first, continuations.length > 0 ? undefined : closing,
        );
        await this.postContinuationsDirectly(continuations, format, closing);
        return;
      }
    }

    const rendered = renderSlackReplyPart(
      first,
      format,
      continuations.length > 0 ? undefined : closing,
      this.options.liveAgentHandles,
    );
    const postPayload = {
      channel: this.target.channelId,
      thread_ts: this.target.threadTs,
      ...rendered,
      ...(forcePostFallback && fallbackOperationId
        ? { client_msg_id: slackClientMessageId(fallbackOperationId) }
        : {}),
      ...this.persona(),
    };
    const attemptId = await this.observeBeforeDelivery({
      method: 'slack_chat_post_message',
      approvedOutput: approvedText,
      renderedPayload: JSON.stringify({ method: 'slack_chat_post_message', payload: postPayload }),
    });
    try {
      this.options.answerMarks?.send();
      this.options.timeline?.mark('presenterSend');
      const posted = await this.client.chat.postMessage(postPayload);
      this.options.answerMarks?.ack();
      this.observeAnswerVisible();
      if (forcePostFallback) {
        // Persist the exact replacement coordinate before the Work delivery
        // receipt. A restart can then settle Work without posting again.
        await agentView?.markFallbackDelivered(posted.ts);
      }
      await this.observeAfterDelivery({
        attemptId,
        outcome: 'delivered',
        deliveryRef: slackDeliveryRef(this.target.channelId, posted.ts),
      });
      if (typeof posted.ts === 'string' && posted.ts) {
        // The files and cards travel with the message that closes the reply.
        await this.notifyPublicDelivery(
          posted.ts, first, continuations.length > 0 ? undefined : closing,
        );
      }
    } catch (error) {
      const outcome = this.deliveryOutcome(error);
      if (forcePostFallback) {
        await agentView?.markFallbackDeliveryFailed(outcome);
      }
      await this.observeAfterDelivery({
        attemptId,
        outcome,
        safeFailureCode: outcome === 'failed' ? 'slack_post_failed' : 'slack_post_unknown',
      });
      throw error;
    }
    if (durable) await this.deliverDurableContinuations(agentView!);
    else await this.postContinuationsDirectly(continuations, format, closing);
  }

  /** Follow-ups of a durable plan; a failure leaves them to presentation repair. */
  private async deliverDurableContinuations(
    agentView: SlackPresenterAgentView,
  ): Promise<void> {
    try {
      await agentView.deliverContinuations({
        onDelivered: (messageTs, text, closing) => this.notifyPublicDelivery(messageTs, text, closing),
      });
    } catch {
      console.warn('[chickpea] Slack reply continuations deferred to presentation repair');
    }
  }

  /** Surfaces without a durable presentation post follow-ups best effort, in order. */
  private async postContinuationsDirectly(
    continuations: readonly string[],
    format: SlackReplyFormat,
    closing: SlackReplyClosing,
  ): Promise<void> {
    for (const [index, text] of continuations.entries()) {
      const last = index === continuations.length - 1;
      try {
        const posted = await this.client.chat.postMessage({
          ...renderSlackReplyPart(text, format, last ? closing : undefined, this.options.liveAgentHandles),
          channel: this.target.channelId,
          thread_ts: this.target.threadTs,
          ...this.persona(),
        } as unknown as Parameters<WebClient['chat']['postMessage']>[0]);
        if (typeof posted.ts === 'string' && posted.ts) {
          await this.notifyPublicDelivery(posted.ts, text, last ? closing : undefined);
        }
      } catch {
        // The final is already delivered; never retry it for a follow-up.
        console.warn('[chickpea] Slack reply continuation failed');
        return;
      }
    }
  }

  async markCanonicalPresentationFinalized(): Promise<void> {
    const agentView = this.options.agentViewPresentation;
    if (!agentView || await agentView.hasPresentation?.() === false) return;
    await agentView.markCanonicalFinalized();
  }

  /** Deliver channel-contextual information only to the requesting member. */
  async deliverRequesterOnly(
    text: string,
    format: SlackReplyFormat,
    tablePresentation?: SlackClosingInput,
  ): Promise<void> {
    if (!this.target.userId) {
      throw new Error('Requester-only Slack delivery requires a target user.');
    }
    // An ephemeral reply cannot continue in a thread; it ends with the
    // shortened note instead.
    const displayText = slackReplyParts(
      canonicalSlackReplyText(text, format),
      format,
      { maxParts: 1 },
    )[0]!;
    const renderedTable = renderSlackReplyTable(tablePresentation, displayText);
    const rendered = renderSlackReplyPart(displayText, format, {
      footer: this.replyFooter(),
      ...slackReplyClosingExtras(renderedTable),
    });
    const payload = {
      channel: this.target.channelId,
      user: this.target.userId,
      ...rendered,
      ...this.persona(),
    };
    const attemptId = await this.observeBeforeDelivery({
      method: 'slack_chat_post_ephemeral',
      approvedOutput: displayText,
      renderedPayload: JSON.stringify({ method: 'slack_chat_post_ephemeral', payload }),
    });
    try {
      const posted = await this.client.chat.postEphemeral(payload);
      await this.observeAfterDelivery({
        attemptId,
        outcome: 'delivered',
        deliveryRef: slackDeliveryRef(this.target.channelId, posted.message_ts),
      });
    } catch (error) {
      const outcome = this.deliveryOutcome(error);
      await this.observeAfterDelivery({
        attemptId,
        outcome,
        safeFailureCode: outcome === 'failed'
          ? 'slack_ephemeral_failed'
          : 'slack_ephemeral_unknown',
      });
      throw error;
    }
  }

  private async observeBeforeDelivery(
    input: Parameters<SlackDeliveryObserver['beforeDelivery']>[0],
  ): Promise<string | undefined> {
    try {
      return await this.deliveryObserver?.beforeDelivery(input);
    } catch (error) {
      if (this.options.deliverySafety === 'ledger') throw error;
      console.warn('[work] Slack delivery observation failed; delivery will continue');
      return undefined;
    }
  }

  private observeAnswerVisible(): void {
    try {
      this.options.onAnswerVisible?.();
    } catch {
      // Latency observation cannot fail a final Slack already accepted.
    }
  }

  /** `closing`: the cards and files this message carries; they are recorded with it. */
  private async notifyPublicDelivery(
    messageTs: string,
    text: string,
    closing?: Pick<SlackReplyClosing, 'components' | 'files'>,
  ): Promise<void> {
    try {
      const { images, fileRefs } = recordedArtifactFiles(closing?.files);
      await this.options.onPublicDelivery?.({
        messageTs, text: recordedSlackReplyText(text, closing), ...(images.length ? { images } : {}), ...(fileRefs.length ? { fileRefs } : {}),
      });
    } catch {
      // Slack delivery is the commit point. Ledger repair must never turn a
      // confirmed final into a duplicate-delivery retry.
      console.warn('[chickpea] Slack public-context recording failed');
    }
  }

  private async observeAfterDelivery(
    input: Parameters<SlackDeliveryObserver['afterDelivery']>[0],
  ): Promise<void> {
    try {
      await this.deliveryObserver?.afterDelivery(input);
    } catch (error) {
      if (this.options.deliverySafety === 'ledger') throw error;
      console.warn('[work] Slack delivery outcome observation failed');
    }
  }

  private deliveryOutcome(error: unknown): 'failed' | 'unknown' {
    return this.options.deliverySafety === 'ledger'
      ? slackDeliveryFailureOutcome(error)
      : 'failed';
  }

  /** Replace the footer's model label, for a label only the finished reply can decide. */
  setFooterModelLabel(modelLabel: string | undefined): void {
    this.target.modelLabel = modelLabel;
  }

  /** Set the footer's memory items, known only once the turn's memory is prepared. */
  setMemoryFooterItems(memoryItems: readonly string[]): void {
    this.target.memoryFooterItems = memoryItems;
  }

  /** Mark the reply a model-key repair reply, known only once its model fails readiness. */
  setFooterModelRepair(): void {
    this.target.modelRepair = true;
  }

  private replyFooter(): SlackReplyFooter {
    return {
      agentName: this.target.agentName,
      modelLabel: this.target.modelLabel,
      agentId: this.target.agentId,
      publicUrl: this.target.publicUrl,
      memoryItems: this.target.memoryFooterItems,
      ...(this.target.modelRepair ? { modelRepair: true } : {}),
    };
  }

  /**
   * A note only the requester sees in the thread, after the reply: an
   * ephemeral message, or an ordinary reply in a DM. Best effort.
   */
  async deliverPrivateNote(note: SlackNote): Promise<void> {
    const { channelId, threadTs, userId } = this.target;
    if (!userId) return;
    try {
      const { postPrivateNote } = await import('./funding-refusal-reply.ts');
      await postPrivateNote(this.client.chat, { channelId, threadTs, userId, persona: this.persona() }, note);
    } catch {
      console.warn('[chickpea] A private note to the requester was not delivered');
    }
  }

  private persona(): { username?: string; icon_url?: string } {
    if (this.target.visibleOwner?.kind === 'chickpea' || this.target.visibleOwner?.kind === 'agent_app') return {};
    if (this.target.visibleOwner?.kind === 'selected_agent') {
      return {
        username: this.target.visibleOwner.persona.name,
        icon_url: this.target.visibleOwner.persona.avatarUrl,
      };
    }
    return {
      username: this.target.agentName,
      ...(this.target.agentAvatarUrl ? { icon_url: this.target.agentAvatarUrl } : {}),
    };
  }

}

function activitySurface(
  messageTs: string | undefined,
  durable?: SlackActivityWrite,
): SemanticActivityTelemetrySurface {
  return messageTs || durable?.surface === 'message' ? 'legacy_message' : 'assistant_status';
}

function transportTelemetryOutcome(
  certainty: SlackActivityReceiptCertainty,
): 'acknowledged' | 'rejected' | 'ambiguous' {
  if (certainty === 'acknowledged') return 'acknowledged';
  return certainty === 'unknown' ? 'ambiguous' : 'rejected';
}

function clearTelemetryOutcome(
  certainty: SlackActivityReceiptCertainty,
): 'acknowledged' | 'rejected' | 'ambiguous' {
  return transportTelemetryOutcome(certainty);
}

/** Replay a previously persisted adapter render without invoking the agent or
 * re-rendering from mutable Agent/config state. */
export interface PersistedSlackDeliveryReceipt {
  method: string;
  deliveryRef: string;
  terminalTaskStatus?: 'complete' | 'error';
}

export async function deliverPersistedSlackPayload(
  client: WebClient,
  renderedPayload: string,
): Promise<PersistedSlackDeliveryReceipt> {
  const envelope = parsePersistedEnvelope(renderedPayload);
  if (envelope.method === 'slack_reaction_add') {
    try {
      try {
        const receipt = await addReactionChain(client, envelope.names, {
          channelId: envelope.channel,
          messageTs: envelope.timestamp,
        });
        return {
          method: envelope.method,
          deliveryRef: `slack:${envelope.channel}:${envelope.timestamp}:reaction:${receipt.name}`,
        };
      } catch (error) {
        if (slackDeliveryFailureOutcome(error) !== 'failed') throw error;
        const posted = await client.chat.postMessage({
          channel: envelope.channel,
          thread_ts: envelope.threadTs,
          text: envelope.fallbackText,
        });
        return {
          method: 'slack_chat_post_message',
          deliveryRef: slackDeliveryRef(envelope.channel, posted.ts),
        };
      }
    } catch (error) {
      throw persistedDeliveryError(error, 'slack_reaction_failed', 'slack_reaction_unknown');
    }
  }
  if (envelope.method === 'slack_chat_post_message') {
    try {
      const response = await client.chat.postMessage(
        envelope.payload as unknown as Parameters<WebClient['chat']['postMessage']>[0],
      );
      const channel = stringField(response, 'channel') ?? stringField(envelope.payload, 'channel');
      const ts = stringField(response, 'ts');
      if (!channel || !ts) throw new PersistedSlackDeliveryError(
        'unknown',
        'slack_delivery_receipt_incomplete',
      );
      return { method: envelope.method, deliveryRef: slackDeliveryRef(channel, ts) };
    } catch (error) {
      throw persistedDeliveryError(error, 'slack_post_failed', 'slack_post_unknown');
    }
  }
  if (envelope.method === 'slack_chat_post_ephemeral') {
    try {
      const response = await client.chat.postEphemeral(
        envelope.payload as unknown as Parameters<WebClient['chat']['postEphemeral']>[0],
      );
      const channel = stringField(envelope.payload, 'channel');
      const ts = stringField(response, 'message_ts');
      if (!channel || !ts) throw new PersistedSlackDeliveryError(
        'unknown',
        'slack_delivery_receipt_incomplete',
      );
      return { method: envelope.method, deliveryRef: slackDeliveryRef(channel, ts) };
    } catch (error) {
      throw persistedDeliveryError(error, 'slack_ephemeral_failed', 'slack_ephemeral_unknown');
    }
  }
  if (envelope.method === 'slack_files_complete') {
    // Completion is never repeated. Replay only reads back whether the exact
    // share exists; a missing share after a confirmed rejection stays owed
    // to the caller's text path, not to another completion.
    try {
      const share = await resolveFileShares(createSlackFileTransport(client), {
        fileIds: envelope.share.fileIds,
        channelId: envelope.share.channel,
        ...(envelope.share.threadTs ? { threadTs: envelope.share.threadTs } : {}),
      });
      if (!share.shared) {
        throw new PersistedSlackDeliveryError('unknown', 'slack_files_complete_unshared');
      }
      return { method: envelope.method, deliveryRef: slackDeliveryRef(share.channelId, share.ts) };
    } catch (error) {
      throw persistedDeliveryError(error, 'slack_files_complete_unshared', 'slack_files_complete_unknown');
    }
  }
  if (envelope.method === 'slack_chat_stream_resume') {
    try {
      await client.chat.stopStream({
        channel: envelope.channel,
        ts: envelope.ts,
        ...envelope.stop,
      });
      return {
        method: envelope.method,
        deliveryRef: slackDeliveryRef(envelope.channel, envelope.ts),
        ...terminalTaskStatusField(envelope),
      };
    } catch (error) {
      throw persistedDeliveryError(
        error,
        'slack_stream_finalize_failed',
        'slack_stream_finalize_unknown',
      );
    }
  }
  if (envelope.method === 'slack_chat_stream_correct') {
    try {
      await client.chat.stopStream({
        channel: envelope.channel,
        ts: envelope.ts,
        ...envelope.stop,
      });
      await client.chat.update(
        envelope.update as unknown as Parameters<WebClient['chat']['update']>[0],
      );
      return {
        method: envelope.method,
        deliveryRef: slackDeliveryRef(envelope.channel, envelope.ts),
        ...terminalTaskStatusField(envelope),
      };
    } catch (error) {
      throw persistedDeliveryError(
        error,
        'slack_stream_correction_failed',
        'slack_stream_correction_unknown',
      );
    }
  }
  try {
    const started = await client.chat.startStream(
      envelope.start as unknown as Parameters<WebClient['chat']['startStream']>[0],
    );
    const channel = stringField(envelope.start, 'channel');
    const ts = stringField(started, 'ts');
    if (!channel || !ts) throw new PersistedSlackDeliveryError(
      'unknown',
      'slack_delivery_receipt_incomplete',
    );
    try {
      await client.chat.stopStream({ channel, ts, ...envelope.stop });
    } catch {
      throw new PersistedSlackDeliveryError('unknown', 'slack_stream_finalize_unknown');
    }
    return {
      method: envelope.method,
      deliveryRef: slackDeliveryRef(channel, ts),
      ...terminalTaskStatusField(envelope),
    };
  } catch (error) {
    throw persistedDeliveryError(error, 'slack_stream_not_started', 'slack_stream_start_unknown');
  }
}

export function slackDeliveryFailureOutcome(error: unknown): 'failed' | 'unknown' {
  if (error instanceof SlackTransportError) return error.effectOutcome;
  const code = error && typeof error === 'object'
    ? (error as { code?: unknown }).code
    : undefined;
  return code === ErrorCode.PlatformError || code === ErrorCode.RateLimitedError
    ? 'failed'
    : 'unknown';
}

function persistedDeliveryError(
  error: unknown,
  failedCode: string,
  unknownCode: string,
): PersistedSlackDeliveryError {
  if (error instanceof PersistedSlackDeliveryError) return error;
  const outcome = slackDeliveryFailureOutcome(error);
  return new PersistedSlackDeliveryError(
    outcome,
    outcome === 'failed' ? failedCode : unknownCode,
  );
}

type PersistedEnvelope =
  | { method: 'slack_chat_post_message'; payload: Record<string, unknown> }
  | { method: 'slack_chat_post_ephemeral'; payload: Record<string, unknown> }
  | {
      method: 'slack_reaction_add';
      semantic: SemanticReaction;
      names: string[];
      channel: string;
      timestamp: string;
      threadTs: string;
      fallbackText: string;
    }
  | {
      method: 'slack_chat_stream';
      start: Record<string, unknown>;
      stop: Record<string, unknown>;
      terminalTaskStatus?: 'complete' | 'error';
    }
  | {
      method: 'slack_chat_stream_resume';
      channel: string;
      ts: string;
      stop: Record<string, unknown>;
      terminalTaskStatus?: 'complete' | 'error';
    }
  | {
      method: 'slack_chat_stream_correct';
      channel: string;
      ts: string;
      stop: Record<string, unknown>;
      update: Record<string, unknown>;
      terminalTaskStatus?: 'complete' | 'error';
    }
  | {
      method: 'slack_files_complete';
      completion: Record<string, unknown>;
      rejectedFallback: Record<string, unknown>;
      share: { fileIds: string[]; channel: string; threadTs?: string };
    };

export function parsePersistedEnvelope(raw: string): PersistedEnvelope {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new PersistedSlackDeliveryError('unknown', 'slack_render_invalid');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new PersistedSlackDeliveryError('unknown', 'slack_render_invalid');
  }
  const record = parsed as Record<string, unknown>;
  if (
    record.method === 'slack_reaction_add' &&
    typeof record.semantic === 'string' &&
    SEMANTIC_REACTIONS.includes(record.semantic as SemanticReaction) &&
    Array.isArray(record.names) && record.names.length > 0 && record.names.length <= 3 &&
    record.names.every((name) => typeof name === 'string' && /^[a-z0-9_+-]{1,80}$/.test(name)) &&
    typeof record.channel === 'string' && record.channel.length > 0 &&
    typeof record.timestamp === 'string' && record.timestamp.length > 0 &&
    typeof record.threadTs === 'string' && record.threadTs.length > 0 &&
    typeof record.fallbackText === 'string'
  ) {
    return {
      method: record.method,
      semantic: record.semantic as SemanticReaction,
      names: record.names,
      channel: record.channel,
      timestamp: record.timestamp,
      threadTs: record.threadTs,
      fallbackText: record.fallbackText,
    };
  }
  if (
    (record.method === 'slack_chat_post_message' ||
      record.method === 'slack_chat_post_ephemeral') &&
    isRecord(record.payload)
  ) {
    return { method: record.method, payload: record.payload };
  }
  if (
    record.method === 'slack_chat_stream' &&
    isRecord(record.start) &&
    isRecord(record.stop)
  ) {
    return {
      method: record.method,
      start: record.start,
      stop: record.stop,
      ...terminalTaskStatusField(record),
    };
  }
  if (
    record.method === 'slack_chat_stream_resume' &&
    typeof record.channel === 'string' && record.channel.length > 0 &&
    typeof record.ts === 'string' && record.ts.length > 0 &&
    isRecord(record.stop)
  ) {
    return {
      method: record.method,
      channel: record.channel,
      ts: record.ts,
      stop: record.stop,
      ...terminalTaskStatusField(record),
    };
  }
  if (
    record.method === 'slack_files_complete' &&
    isRecord(record.completion) && isRecord(record.share) && isRecord(record.rejectedFallback) &&
    Array.isArray(record.share.fileIds) && record.share.fileIds.length > 0 && record.share.fileIds.length <= 10 &&
    record.share.fileIds.every((id) => typeof id === 'string' && /^F[A-Z0-9]{6,40}$/.test(id)) &&
    new Set(record.share.fileIds).size === record.share.fileIds.length &&
    typeof record.share.channel === 'string' && record.share.channel.length > 0 &&
    record.rejectedFallback.channel === record.share.channel &&
    record.completion.channel_id === record.share.channel &&
    (record.rejectedFallback.thread_ts ?? '') === (record.share.threadTs ?? '') &&
    (record.completion.thread_ts ?? '') === (record.share.threadTs ?? '') &&
    (record.share.threadTs === undefined ||
      (typeof record.share.threadTs === 'string' && /^\d{1,20}\.\d{1,10}$/.test(record.share.threadTs)))
  ) {
    return {
      method: record.method,
      completion: record.completion,
      rejectedFallback: record.rejectedFallback,
      share: {
        fileIds: record.share.fileIds as string[],
        channel: record.share.channel,
        ...(typeof record.share.threadTs === 'string' ? { threadTs: record.share.threadTs } : {}),
      },
    };
  }
  if (
    record.method === 'slack_chat_stream_correct' &&
    typeof record.channel === 'string' && record.channel.length > 0 &&
    typeof record.ts === 'string' && record.ts.length > 0 &&
    isRecord(record.stop) && isRecord(record.update)
  ) {
    return {
      method: record.method,
      channel: record.channel,
      ts: record.ts,
      stop: record.stop,
      update: record.update,
      ...terminalTaskStatusField(record),
    };
  }
  throw new PersistedSlackDeliveryError('unknown', 'slack_render_invalid');
}

/** Only the ledger's durable confirmed-rejection branch may select this render. */
export function rejectedFileFallbackPayload(raw: string): string {
  const envelope = parsePersistedEnvelope(raw);
  if (envelope.method !== 'slack_files_complete') {
    throw new PersistedSlackDeliveryError('unknown', 'slack_render_invalid');
  }
  return JSON.stringify({ method: 'slack_chat_post_message', payload: envelope.rejectedFallback });
}

function terminalTaskStatusField(
  record: { terminalTaskStatus?: unknown },
): { terminalTaskStatus?: 'complete' | 'error' } {
  return record.terminalTaskStatus === 'complete' || record.terminalTaskStatus === 'error'
    ? { terminalTaskStatus: record.terminalTaskStatus }
    : {};
}

function stringField(value: unknown, key: string): string | undefined {
  return isRecord(value) && typeof value[key] === 'string' && value[key]
    ? value[key]
    : undefined;
}

export function parseSlackDeliveryRef(ref: string | undefined): { channelId: string; messageTs: string } | undefined {
  const match = /^slack:([^:]+):([0-9]+(?:\.[0-9]+)?)$/.exec(ref ?? '');
  return match ? { channelId: match[1]!, messageTs: match[2]! } : undefined;
}

function slackDeliveryRef(channelId: string, messageTs: unknown): string {
  const safeTs = typeof messageTs === 'string' && /^[0-9]+(?:\.[0-9]+)?$/.test(messageTs)
    ? messageTs
    : 'acknowledged';
  return `slack:${channelId}:${safeTs}`;
}

export function isMissingFilesScopeError(err: unknown): boolean {
  if (err instanceof SlackTransportError) {
    return err.code === 'missing_scope' || err.code === 'not_allowed_token_type';
  }
  if (!err || typeof err !== 'object') return false;
  const data = (err as { data?: unknown }).data;
  if (!data || typeof data !== 'object') return false;
  const error = (data as { error?: unknown }).error;
  return error === 'missing_scope' || error === 'not_allowed_token_type';
}

/**
 * Where Chickpea's mid-run 👀 goes (R12, KTD9): the message's own
 * coordinates, as its TurnJob records the receipt.
 */
export function slackMidRunReceipt(coordinate: SlackReactionCoordinate): TurnMidRunReceipt {
  return {
    channelId: coordinate.channelId,
    messageTs: coordinate.messageTs,
    name: reactionFallbacks('seen_mid_run')[0]!,
  };
}

/**
 * Add one of Chickpea's own receipt reactions (KTD9). `created: false` when
 * Slack already shows Chickpea's reaction there, which it then never removes.
 */
export function addSlackReceiptReaction(
  client: Pick<WebClient, 'reactions'>,
  reaction: ReceiptReaction,
  coordinate: SlackReactionCoordinate,
): Promise<SlackReactionReceipt> {
  return addReactionChain(client, reactionFallbacks(reaction), coordinate);
}

/**
 * Remove Chickpea's reaction from one message. Slack removes only the
 * caller's own; a reaction already gone counts as removed.
 */
export async function removeSlackReaction(
  client: Pick<WebClient, 'reactions'>,
  name: string,
  coordinate: SlackReactionCoordinate,
): Promise<void> {
  try {
    await client.reactions.remove({
      name,
      channel: coordinate.channelId,
      timestamp: coordinate.messageTs,
    });
  } catch (error) {
    if (slackPlatformErrorCode(error) === 'no_reaction') return;
    throw error;
  }
}

/**
 * Replace Chickpea's 👀 with 👍 once a run read the message (`read`, R14).
 * The state store recorded the swap owed before this runs, so a 👍 Slack
 * already shows here is an earlier attempt's and counts as Chickpea's own.
 * Returns the receipt that stands afterwards.
 */
export async function swapReceiptForRead(
  client: Pick<WebClient, 'reactions'>,
  receipt: TurnMidRunReceipt,
): Promise<NonNullable<SlackInteractionProgress['acknowledgment']>> {
  await removeSlackReaction(client, receipt.name, receipt);
  const added = await addSlackReceiptReaction(client, 'read', receipt);
  return {
    channelId: receipt.channelId,
    messageTs: receipt.messageTs,
    name: added.name,
    created: true,
    cleanup: 'pending',
    reaction: 'read',
    read: 'done',
  };
}

/**
 * Remove one of Chickpea's receipts. While its 👍 is owed the swap may have
 * added it before recording it, so both emoji come off.
 */
export async function removeSlackReceipt(
  client: Pick<WebClient, 'reactions'>,
  receipt: TurnMidRunReceipt & { read?: 'owed' | 'done' },
): Promise<void> {
  const names = receipt.read === 'owed'
    ? new Set([receipt.name, ...reactionFallbacks('read')])
    : [receipt.name];
  for (const name of names) await removeSlackReaction(client, name, receipt);
}

async function addReactionChain(
  client: Pick<WebClient, 'reactions'>,
  names: readonly string[],
  coordinate: SlackReactionCoordinate,
): Promise<SlackReactionReceipt> {
  let lastError: unknown;
  for (const name of names) {
    try {
      await client.reactions.add({
        name,
        channel: coordinate.channelId,
        timestamp: coordinate.messageTs,
      });
      return { name, created: true };
    } catch (error) {
      const code = slackPlatformErrorCode(error);
      if (code === 'already_reacted') return { name, created: false };
      lastError = error;
      if (code === 'invalid_name') continue;
      throw error;
    }
  }
  throw lastError ?? new PersistedSlackDeliveryError('failed', 'slack_reaction_failed');
}

function slackRateRetryAfterMs(error: unknown): number | undefined {
  if (error instanceof SlackTransportError) {
    if (error.retryAfterMs !== undefined) return Math.min(15 * 60_000, error.retryAfterMs);
    if (error.code.includes('429') || error.code.includes('ratelimit')) return 1_000;
    return undefined;
  }
  if (!error || typeof error !== 'object' ||
      (error as { code?: unknown }).code !== ErrorCode.RateLimitedError) return undefined;
  const seconds = (error as { retryAfter?: unknown }).retryAfter;
  return Math.min(
    15 * 60_000,
    Math.max(1_000, Math.floor((typeof seconds === 'number' && Number.isFinite(seconds)
      ? seconds
      : 1) * 1_000)),
  );
}

function renderWorkChecklist(checklist: readonly string[], complete: boolean | 'failed'): {
  text: string;
  blocks: Array<{
    type: 'section';
    block_id: 'chickpea_work_checklist';
    text: { type: 'mrkdwn'; text: string };
  }>;
} {
  // Labels are classifier-written; a mrkdwn section would ping a plain `@here`.
  const lines = checklist.map((item, index) =>
    `${complete === true ? '✓' : complete === 'failed' ? '×' : index === 0 ? '✱' : '○'} ${escapeMrkdwn(item)}`
  );
  const text = lines.join('\n');
  return {
    text,
    blocks: [{
      type: 'section',
      block_id: 'chickpea_work_checklist',
      text: { type: 'mrkdwn', text },
    }],
  };
}

function renderMilestonePlan(plan: SlackPresentationPlanV3): {
  text: string;
  blocks: Array<{
    type: 'section';
    block_id: 'chickpea_milestone_plan';
    text: { type: 'mrkdwn'; text: string };
  }>;
} | undefined {
  if (plan.tasks.length < 2 || plan.tasks.length > 4 ||
      plan.tasks.every((task) => task.status === 'pending')) return undefined;
  const lines = plan.tasks.map((task) => {
    const marker = task.outcome === 'not_run'
      ? '⊘'
      : task.status === 'complete'
        ? '✓'
        : task.status === 'error'
          ? '×'
          : task.status === 'in_progress'
            ? '✱'
            : '○';
    return `${marker} ${escapeMrkdwn(task.title)}${task.detail ? ` — ${escapeMrkdwn(task.detail)}` : ''}`;
  });
  const text = lines.join('\n');
  return {
    text,
    blocks: [{
      type: 'section',
      block_id: 'chickpea_milestone_plan',
      text: { type: 'mrkdwn', text },
    }],
  };
}

export function reactionTextEquivalent(reaction: SemanticReaction): string {
  switch (reaction) {
    case 'agreement': return 'Sounds good.';
    case 'done': return 'Done.';
    case 'seen': return 'Seen.';
    case 'appreciation': return 'Thank you.';
    case 'midwork_seen': return 'Seen.';
    case 'merged': return 'Merged.';
    case 'failed': return 'Failed.';
    case 'approved': return 'Approved.';
    case 'work_ack': return 'I picked this up.';
  }
}
