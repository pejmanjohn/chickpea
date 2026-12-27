import { NamedError } from '../core-error.ts';
import { errorKind, slackCode } from '../observability/error-facts.ts';
import { knownSlackCode } from '../observability/run-failure.ts';
import { ErrorCode, type WebClient, type ChatPostMessageResponse } from '@slack/web-api';

import type { PlatformEnv } from '../config/state-backend.ts';
import type { ConfigStore } from '../config/store.ts';
import type { CustomAgentConfig } from '../config/types.ts';
import {
  recordDeliveredSlackAgentMessage,
  recordedArtifactFiles,
  type SlackPublicDelivery,
} from '../slack/public-context.ts';
import {
  appendSlackReplyFooter,
  buildSlackAdminUrl,
  canonicalSlackReplyText,
  renderSlackArtifactMessage,
  renderSlackMessage,
  type RenderedSlackMessage,
  type SlackReplyFooter,
} from '../slack/message-format.ts';
import { ROUTINE_LIMITS } from './limits.ts';
import {
  resolveRoutineRuntimeAccess,
  RoutineRuntimeError,
  type RoutineRuntimeAccess,
} from './runtime.ts';
import type {
  RoutineDefinition,
  RoutineDeliveryFailureClass,
  RoutineRecoveryDelivery,
  RoutineResultComponentsV1,
  RoutineRun,
  RoutineStore,
} from './types.ts';
import type { ShadowWorkLifecycle } from '../work/lifecycle.ts';
import { agentAvatarUrlForPresentation } from '../slack/agent-presence/avatar-assets.ts';
import {
  isCompletedSlackArtifactReceipt,
  selectDeliverableArtifacts,
  type CompletedSlackArtifactReceipt,
  type SlackArtifactReceipt,
} from '../slack/artifact-receipts.ts';
import type { SlackFileTransport } from '../slack/file-transport.ts';
import { createSlackWebClient } from '../slack/web-client.ts';
import { ARTIFACT_UNDELIVERED_NOTE } from '../slack/web-client-presenter.ts';
import type { SlackStateStore } from '../slack/claim-store.ts';
import {
  recordedSlackReplyText,
  renderSlackReplyPart,
  slackReplyClosingExtras,
  type RenderedSlackReplyExtras,
} from '../slack/reply-continuations.ts';
import { surfaceMessenger, type UiSurfaceMessenger } from '../slack/ui/host-surfaces.ts';
import { isDisplaySurface } from '../slack/ui/surface.ts';
import { definiteContentRejection } from '../slack/agent-view-presentation.ts';
import type { RoutinePostComponents } from './post-components.ts';
import type { RoutinePostPlace, RoutineReadBack } from './day-post.ts';
import { noticeRunId } from './ids.ts';
import type { RoutineNoticeKind } from './recovery-types.ts';

const ROUTINE_SLACK_TIMEOUT_MS = 10_000;
const DEFINITIVE_DIRECT_THREAD_ERRORS = new Set([
  'cannot_reply_to_message',
  'restricted_action_non_threadable_channel',
  'restricted_action_thread_locked',
]);
const UNAVAILABLE_DESTINATION_ERRORS = new Set(['channel_not_found', 'is_archived', 'not_in_channel']);
/** Slack's answer to a bot no longer in the conversation: a definite refusal, so nothing was posted. */
const BOT_NOT_THERE_ERRORS = new Set(['channel_not_found', 'not_in_channel']);

export const DIRECT_ROUTINE_RECOVERY_NOTICE =
  'Chickpea paused private scheduled work because its original thread could not receive a reply. Ask Chickpea here to list private schedules.';
export const DIRECT_ROUTINE_CONSECUTIVE_FAILURE_NOTICE =
  'Chickpea paused private scheduled work after repeated failures. Ask Chickpea here to list private schedules and resume it after reviewing the issue.';
const DIRECT_ROUTINE_UNKNOWN_OUTCOME_NOTICE =
  'Chickpea paused private scheduled work because a result may have been delivered without a confirmed outcome. Ask Chickpea here to list private schedules before resuming it.';
export const CHANNEL_ROUTINE_CONSECUTIVE_FAILURE_NOTICE =
  'Chickpea paused scheduled work after repeated failures. Ask Chickpea in this channel to list schedules and resume it after reviewing the issue.';
export const CHANNEL_ROUTINE_UNKNOWN_OUTCOME_NOTICE =
  'Chickpea paused scheduled work because a result may have been delivered without a confirmed outcome. Ask Chickpea in this channel to list schedules before resuming it.';

export interface RoutineDeliveryReceipt {
  channelId: string;
  messageTs: string;
}

/**
 * The thread record a run's posts go in as the Agent's own messages
 * (recordRoutinePost). A top-level Channel post also routes its thread to
 * the Agent (routeRoutineThread).
 */
export type RoutineThreadRecord = Pick<ConfigStore, 'getWorkspaceInstallation' | 'putSlackPublicContext' | 'putAgentThreadRoute'>;

type RoutineRecoveryDeliveryOutcome =
  | 'accepted'
  | 'definitive_failure'
  | 'unknown'
  | 'superseded';

export async function drainRoutinePauseNotices(
  input: { store: RoutineStore; env: PlatformEnv; limit?: number },
  dependencies: {
    resolveAccess?: typeof resolveRoutineRuntimeAccess;
    now?: () => number;
  } = {},
): Promise<{ scanned: number; settled: number }> {
  const pending = await input.store.listPendingRecoveryDeliveries(input.limit ?? 25);
  const now = dependencies.now ?? Date.now;
  const { sweepRunNotice } = await import('./recovery-window.ts');
  let settled = 0;
  for (const notice of pending) {
    const run = await input.store.getRun(noticeRunId(notice.occurrenceId));
    const routine = run ? await input.store.getRoutineOrTrigger(run.routineId) : undefined;
    if (!run || !routine || !eligibleRecoveryNotice(routine, notice, run)) {
      if (await settleRecoveryNoticeWithoutPosting(input.store, notice.occurrenceId, now())) settled += 1;
      continue;
    }
    // Only a run's own record is settled by the run's own notice.
    const swept = notice.occurrenceId !== run.id ? 'post' : await sweepRunNotice(input.store, run, now());
    if (swept !== 'post') {
      if (swept) settled += 1;
      continue;
    }
    try {
      const access = await (dependencies.resolveAccess ?? resolveRoutineRuntimeAccess)(
        run,
        routine,
        input.env, { notice: true },
      );
      const outcome = await deliverRoutineRecoveryNotice({
        store: input.store,
        run,
        routine,
        access,
        noticeId: notice.occurrenceId,
      }, access.client);
      if (outcome !== 'superseded') {
        settled += 1;
      } else {
        const current = await input.store.getRecoveryDelivery(notice.occurrenceId);
        if (current?.status === 'pending' && current.claimedAt === null) {
          await input.store.deferRecoveryDelivery({ occurrenceId: notice.occurrenceId, at: now() });
        }
      }
    } catch {
      // Access is resolved before claiming the notice, so a transient preflight
      // failure stays pending for a later scheduled heartbeat. Moving it to the
      // back prevents one unavailable identity from starving newer notices.
      await input.store.deferRecoveryDelivery({ occurrenceId: notice.occurrenceId, at: now() }).catch(() => undefined);
    }
  }
  return { scanned: pending.length, settled };
}

/**
 * One at-most-once Slack delivery of a routine result. Ambiguous transport
 * failures are never retried; a post whose components Slack refuses for good
 * posts once more as its text alone. Privately completed files for this destination
 * appear through labeled permalinks in the same customized result message.
 * Undefined when it repeats today's post, so nothing is posted.
 */
export async function deliverRoutineResult(
  input: {
    store: RoutineStore;
    run: RoutineRun;
    routine: RoutineDefinition;
    access: RoutineRuntimeAccess;
    message: string;
    /** Each posted on its own after `message`, as text with the scheduled footer. */
    moreMessages?: readonly string[];
    changeKeyHash: string | null;
    artifacts?: readonly SlackArtifactReceipt[];
    workLifecycle?: ShadowWorkLifecycle;
    threadRecord?: RoutineThreadRecord;
    respeak?: () => Promise<RoutineRuntimeAccess>;
    now?: () => number;
    sleep?: (delayMs: number) => Promise<void>;
    fileTransport?: SlackFileTransport;
    /**
     * The run's cards, chart, details, table and buttons: the first post's,
     * each later post's aligned with `moreMessages`, and the store their
     * surfaces are kept in.
     */
    components?: {
      value?: RoutineResultComponentsV1;
      more?: ReadonlyArray<RoutineResultComponentsV1 | null>;
      state: () => SlackStateStore;
    };
    beforePost?: () => Promise<void>;
    readBack?: RoutineReadBack;
    retryRateLimited?: boolean;
  },
  client: WebClient = input.access.client ?? createRoutineSlackClient(requiredRoutineBotToken(input.access)),
): Promise<RoutineDeliveryReceipt | undefined> {
  const { message, completedFiles, footer, post } = await routineResultPost(input);
  const rendered = completedFiles.length > 0
    ? renderSlackArtifactMessage(message, 'markdown', {
      ...footer,
      includeConfigureLink: false,
      scheduled: true,
    }, completedFiles, post?.extras?.fallbackText || undefined)
    : renderRoutineDelivery(message, footer, post?.extras);
  return deliverRoutineSlackMessage({
    ...input,
    approvedOutput: canonicalSlackReplyText(input.message, 'markdown'),
    // As a reply's record does: the note on a file Slack did not take, the cards it carries, and the files it shares.
    recordedPost: { text: recordedPostText(message, post, completedFiles), ...recordedArtifactFiles(completedFiles) },
    unfurlArtifacts: completedFiles.length > 0,
    // What the refused components said rides in the text, as it does beside files.
    ...(completedFiles.length === 0 && post?.extras
      ? { textOnly: routineTextOnly(message, post.extras.fallbackText, footer) }
      : {}),
    ...routineAfterDelivered(input, post, message),
    ...(input.moreMessages?.length
      ? { morePosts: await Promise.all(input.moreMessages.map((text, index) => routineMorePost(input, text, footer, index + 2))) }
      : {}),
  }, rendered, client);
}

/** A post after the first: its text with the scheduled footer, and its own components, as the first carries its own. */
async function routineMorePost(
  input: Parameters<typeof deliverRoutineResult>[0],
  text: string,
  footer: SlackReplyFooter,
  post: number,
): Promise<RoutineMorePost> {
  const value = input.components?.more?.[post - 2];
  const components = value ? await routinePostComponents(input, value, text, false, post) : undefined;
  const extras = components?.extras;
  return {
    rendered: renderRoutineDelivery(text, footer, extras),
    text: recordedPostText(text, components),
    ...(extras ? { textOnly: routineTextOnly(text, extras.fallbackText, footer) } : {}),
    ...routineAfterDelivered(input, components, text),
  };
}

/** A post's words for its thread's record: its text and the cards it carries. */
function recordedPostText(
  message: string,
  post: RoutinePostComponents | undefined,
  files: readonly CompletedSlackArtifactReceipt[] = [],
): string {
  const components = post?.extras?.components;
  return recordedSlackReplyText(canonicalSlackReplyText(message, 'markdown'), { ...(components ? { components } : {}), files });
}

function routineTextOnly(message: string, fallbackText: string, footer: SlackReplyFooter): RoutineTextOnlyPost {
  const text = fallbackText ? `${message}\n\n${fallbackText}` : message;
  return { rendered: renderRoutineDelivery(text, footer), text: canonicalSlackReplyText(text, 'markdown') };
}

/** The post the run makes at `index`, from 0, as read back after its acknowledgement was lost. */
export async function routineReadBackPost(input: Parameters<typeof deliverRoutineResult>[0], index: number) {
  if (index === 0) {
    const { message, completedFiles, post } = await routineResultPost(input);
    return {
      text: recordedPostText(input.message, post, completedFiles), ...recordedArtifactFiles(completedFiles),
      ...routineAfterDelivered(input, post, message),
    };
  }
  const { text, afterDelivered } = await routineMorePost(input, input.moreMessages![index - 1]!, routineReplyFooter(input.access, input.routine), index + 1);
  return { text, ...(afterDelivered ? { afterDelivered } : {}) };
}

/** The result's text, files, footer and components as its post carries them. */
async function routineResultPost(input: Parameters<typeof deliverRoutineResult>[0]) {
  const files = selectDeliverableArtifacts(input.artifacts, {
    workspaceId: input.routine.workspaceId,
    agentId: input.access.config.agentId,
    channelId: input.routine.channelId,
    threadTs: input.routine.destination.threadTs,
  });
  if ((input.artifacts?.length ?? 0) > files.length) {
    throw new RoutineRuntimeError('result_invalid', 'Staged files do not match the saved destination.');
  }
  const completedFiles = files.filter(isCompletedSlackArtifactReceipt);
  const message = completedFiles.length < files.length
    ? `${ARTIFACT_UNDELIVERED_NOTE}\n\n${input.message}`
    : input.message;
  const footer = routineReplyFooter(input.access, input.routine);
  const value = input.components?.value;
  const post = value ? await routinePostComponents(input, value, message, completedFiles.length > 0) : undefined;
  return { message, completedFiles, footer, post };
}

/** Once the post exists, bind its surfaces and post any remaining controls under it. */
function routineAfterDelivered(
  input: Parameters<typeof deliverRoutineResult>[0],
  post: RoutinePostComponents | undefined,
  message: string,
): { afterDelivered?: (posted: RoutinePosted) => Promise<void> } {
  const surfaceState = input.components?.state;
  return post?.surfaces.length && surfaceState
      ? {
          afterDelivered: async (posted: RoutinePosted) => {
            // A post Slack refused carried the display components; what posts under it still stands.
            const surfaces = posted.textOnly ? post.surfaces.filter(({ spec }) => !isDisplaySurface(spec)) : post.surfaces;
            if (!surfaces.length) return;
            // In a run of several posts, a separate control is one more message to pace.
            const pace = input.moreMessages?.length
              ? () => (input.sleep ?? sleep)(ROUTINE_LIMITS.postSpacingMs)
              : undefined;
            await (await import('./post-components.ts')).recordRoutinePostSurfaces({
              state: surfaceState(),
              run: input.run,
              routine: input.routine,
              agent: posted.access.config.agent,
              surfaces,
              messageTs: posted.messageTs,
              ...(posted.stepBlockIds ? { stepBlockIds: posted.stepBlockIds } : {}),
              ...(posted.dayThreadTs ? { threadTs: posted.dayThreadTs } : {}),
              messenger: (threadTs) => routineSurfaceMessenger(posted, input.routine.channelId, threadTs, pace),
              answerText: message,
            });
          },
        }
      : {};
}

/**
 * One post's components, when the run has a runs-as member to answer its
 * questions. A component that cannot be compiled leaves the post its text.
 */
async function routinePostComponents(
  input: Parameters<typeof deliverRoutineResult>[0],
  components: RoutineResultComponentsV1,
  message: string,
  withFiles: boolean,
  post = 1,
): Promise<RoutinePostComponents | undefined> {
  const requesterUserId = input.access.actorSlackUserId;
  if (!requesterUserId) return undefined;
  const { prepareRoutinePostComponents } = await import('./post-components.ts');
  try {
    return prepareRoutinePostComponents({
      components,
      run: input.run,
      routine: input.routine,
      agentId: input.access.config.agentId,
      requesterUserId,
      message,
      withFiles,
      now: (input.now ?? Date.now)(),
      post,
    });
  } catch {
    console.warn('[chickpea] scheduled post components were not compiled; the post carries its text');
    return undefined;
  }
}

/** Posts in the post's thread, and edits there, as the bot and persona that posted it; `pace` waits before each post. */
function routineSurfaceMessenger(
  posted: RoutinePosted,
  channel: string,
  threadTs: string,
  pace?: () => Promise<void>,
): UiSurfaceMessenger {
  return {
    async post(rendered) {
      await pace?.();
      const response = await posted.client.chat.postMessage({
        channel,
        thread_ts: threadTs,
        text: rendered.text,
        blocks: rendered.blocks,
        unfurl_links: false,
        unfurl_media: false,
        ...routinePersona(posted.access),
      } as unknown as Parameters<WebClient['chat']['postMessage']>[0]);
      return typeof response.ts === 'string' && response.ts ? response.ts : undefined;
    },
    update: surfaceMessenger(posted.client, channel).update,
  };
}

/**
 * The occurrence's one notice: what happened, and what, if anything, the
 * reader can do (notice-copy.ts). Undefined when it already has its notice.
 */
export async function deliverRoutineFailureNotice(
  input: {
    store: RoutineStore;
    run: RoutineRun;
    routine: RoutineDefinition;
    access: RoutineRuntimeAccess;
    publicError: string;
    workLifecycle?: ShadowWorkLifecycle;
    threadRecord?: RoutineThreadRecord;
    now?: () => number;
    sleep?: (delayMs: number) => Promise<void>;
  },
  client: WebClient = input.access.client ?? createRoutineSlackClient(requiredRoutineBotToken(input.access)),
): Promise<RoutineDeliveryReceipt | undefined> {
  const { routineNoticeCopy } = await import('./notice-copy.ts');
  const copy = routineNoticeCopy(input.run, input.routine, input.publicError);
  const stopped = input.routine.state === 'paused' || input.routine.state === 'disabled';
  return deliverRoutineSlackMessage(
    {
      ...input, changeKeyHash: null, approvedOutput: canonicalSlackReplyText(copy.text, 'markdown'),
      notice: stopped ? 'stopped' : 'failure', noticeKind: copy.kind,
    },
    routineNotice(copy.text, input.routine, input.run, input.access),
    client,
  );
}

export function routineNotice(
  text: string,
  routine: RoutineDefinition,
  run: RoutineRun,
  access: RoutineRuntimeAccess,
): RenderedSlackMessage {
  const direct = routine.destination.kind === 'direct_thread';
  return appendSlackReplyFooter(
    appendRoutineRunContext(renderSlackMessage(text, 'markdown'), routine, run, access.publicUrl, access.config.agentId, direct),
    routineReplyFooter(access, routine),
  );
}

export interface ClaimedRoutineMessageInput {
  store: RoutineStore;
  run: RoutineRun;
  routine: RoutineDefinition;
  access: RoutineRuntimeAccess;
  changeKeyHash: string | null;
  approvedOutput: string;
  /** Where a post Slack confirmed goes as the Agent's own message. Absent, it is not recorded. */
  threadRecord?: RoutineThreadRecord;
  /** The post's row in that record when it holds more than `approvedOutput`. */
  recordedPost?: Omit<SlackPublicDelivery, 'messageTs'>;
  unfurlArtifacts?: boolean;
  workLifecycle?: ShadowWorkLifecycle;
  /** Checked access for one more post when the Agent's own bot is gone; a throw posts nothing. */
  respeak?: () => Promise<RoutineRuntimeAccess>;
  /**
   * The post without its components, sent once in its place when Slack
   * refuses its content for good, as a live reply recovers.
   */
  textOnly?: RoutineTextOnlyPost;
  /** Once Slack confirmed the post and its receipt is kept. It must not throw: the post stands. */
  afterDelivered?: (posted: RoutinePosted) => Promise<void>;
  /** Just before it posts; never when nothing is posted. */
  beforePost?: () => Promise<void>;
  /** A notice, not the run's result (day-post.ts), under the notice receipt. */
  notice?: 'failure' | 'stopped';
  noticeKind?: RoutineNoticeKind;
  /** A result rate-limited before Slack took it releases its claim. */
  retryRateLimited?: boolean;
  readBack?: RoutineReadBack;
  /**
   * The run's posts after its first, in order, each its own message where
   * the first goes. Absent for one post, which is delivered as it always was.
   */
  morePosts?: readonly RoutineMorePost[];
  now?: () => number;
  sleep?: (delayMs: number) => Promise<void>;
}

/** A post after a run's first: its text with the scheduled footer and its components, and that text for the thread record. */
export interface RoutineMorePost {
  rendered: RenderedSlackMessage;
  /** Its words for the thread record. */
  text: string;
  /** As the first post's: the post without its components, sent once in its place when Slack refuses its content for good. */
  textOnly?: RoutineTextOnlyPost;
  /** As the first post's: once Slack confirmed it. It must not throw. */
  afterDelivered?: (posted: RoutinePosted) => Promise<void>;
}

/** A post without its components: what is sent, and its words for the thread record. */
interface RoutineTextOnlyPost {
  rendered: RenderedSlackMessage;
  text: string;
}

/** A post Slack confirmed, with the client and access that posted it. */
export interface RoutinePosted {
  messageTs: string;
  client: WebClient;
  access: RoutineRuntimeAccess;
  /** Slack refused the post's content, so its text alone was posted in its place. */
  textOnly: boolean;
  /** The ids of the post's actions blocks, as sent or as Slack holds them. */
  stepBlockIds?: string[];
  /** Today's post this one replied under. */
  dayThreadTs?: string;
}

/** Next steps ride in a post only when their own block is among these (recordRoutinePostSurfaces). */
export function routinePostSteps(blocks: unknown): { stepBlockIds?: string[] } {
  const ids: string[] = (Array.isArray(blocks) ? blocks : [])
    .flatMap((block) => block?.type === 'actions' && typeof block.block_id === 'string' ? [block.block_id] : []);
  return ids.length ? { stepBlockIds: ids } : {};
}

/** The client a routine posts with: its access's own, or one for its bot token. */
export function routineSlackClient(access: RoutineRuntimeAccess): WebClient {
  return access.client ?? createRoutineSlackClient(requiredRoutineBotToken(access));
}

/** Another run of the routine is posting for the same report date: try again after it. */
export class RoutineDeliveryBusyError extends NamedError {
  constructor() {
    super('Another run of this routine is posting for the same report date.');
  }
}

/** Nothing posted, claim released: rate-limited, speaker unverified, or the lease would lapse. */
export class RoutineDeliveryDeferredError extends NamedError {
  constructor(readonly reason: 'slack_rate_limited' | 'speaker_unverified' | 'lease_lapsed' = 'slack_rate_limited') {
    super('Slack did not take the scheduled post yet.');
  }
}

/** Claimed and placed for its report date (day-post.ts). */
export async function deliverRoutineSlackMessage(
  input: ClaimedRoutineMessageInput,
  message: string | RenderedSlackMessage,
  client: WebClient,
): Promise<RoutineDeliveryReceipt | undefined> {
  const place = await (await import('./day-post.ts')).claimRoutinePost(input, client);
  return place && postClaimedRoutineMessage(input, message, client, place);
}

async function postClaimedRoutineMessage(
  input: ClaimedRoutineMessageInput,
  message: string | RenderedSlackMessage,
  client: WebClient,
  place: RoutinePostPlace,
): Promise<RoutineDeliveryReceipt> {
  const { claimedAt } = place;
  const now = input.now ?? Date.now;
  const more = input.morePosts ?? [];
  const dayThreads = [...place.dayThreads];
  const threadTs = () => dayThreads[0] ?? input.routine.destination.threadTs;
  // The run's post this claim is posting: its first carries the files and the Work ledger's attempt.
  let index = place.posted;
  const postAt = (at: number): Pick<RoutineMorePost, 'textOnly' | 'afterDelivered'> & { rendered: string | RenderedSlackMessage } =>
    at === 0
      ? { rendered: message, ...(input.textOnly ? { textOnly: input.textOnly } : {}), ...(input.afterDelivered ? { afterDelivered: input.afterDelivered } : {}) }
      : more[at - 1]!;
  let content = postAt(index).rendered;
  let textOnly = postAt(index).textOnly;
  const payloadFor = (access: RoutineRuntimeAccess) => {
    return {
      channel: input.routine.channelId,
      ...(threadTs() ? { thread_ts: threadTs() } : {}),
      ...(typeof content === 'string' ? { text: content } : content),
      ...routinePersona(access),
      unfurl_links: index === 0 && input.unfurlArtifacts === true,
      unfurl_media: index === 0 && input.unfurlArtifacts === true,
      metadata: index === 0
        ? place.metadata
        : { ...place.metadata, event_payload: { ...place.metadata.event_payload, post: String(index) } },
    };
  };
  let payload = payloadFor(input.access);
  // The Work ledger keeps the run's first post; a claim that resumes after it leaves the ledger alone.
  let lifecycle = index === 0 ? input.workLifecycle : undefined;
  if (index === 0) await input.beforePost?.();
  const workAttemptId = await lifecycle?.beforeDelivery({
    method: 'slack_chat_post_message',
    approvedOutput: input.approvedOutput,
    renderedPayload: JSON.stringify({ method: 'slack_chat_post_message', payload }),
  });

  const releaseUnposted = async (safeFailureCode: string) => {
    // Past its lease the claim may be another attempt's, so only this claim is given back.
    const leaseUntil = claimedAt + ROUTINE_LIMITS.deliveryLeaseMs;
    const after = await input.store.releaseDelivery({ occurrenceId: input.run.id, leaseUntil }).catch(() => undefined);
    await lifecycle?.afterDelivery({ attemptId: workAttemptId, outcome: 'failed', safeFailureCode });
    // That attempt settles the run, so this one must not fail it.
    if (after?.deliveryStatus === 'leased' && after.deliveryLeaseUntil !== leaseUntil) {
      throw new (await import('./day-post.ts')).RoutineDeliverySupersededError();
    }
  };
  const rejectDelivery = async (error: unknown): Promise<never> => {
    const code = slackPlatformErrorCode(error);
    const failureClass = classifyRoutineSlackRejection(error, code, input.routine.destination.kind);
    const outcome = failureClass === 'delivery_unknown' ? 'unknown' : 'failed';
    if (failureClass === 'slack_rate_limited' && input.retryRateLimited && !input.notice) {
      await releaseUnposted(failureClass);
      throw new RoutineDeliveryDeferredError();
    }
    await recordFailedDelivery(input, outcome, now(), failureClass);
    await lifecycle?.afterDelivery({
      attemptId: workAttemptId,
      outcome,
      ...(outcome === 'failed' ? { terminalDisposition: 'failed' as const } : {}),
      safeFailureCode: failureClass,
    });
    const failure = routineDeliveryFailure(failureClass);
    if (knownSlackCode(code)) Object.assign(failure, { slackErrorCode: code });
    throw failure;
  };

  let poster = client;
  let postedAs = input.access;
  let respeak = input.access.speaker?.kind === 'own_bot' ? input.respeak : undefined;
  let receipt: RoutineDeliveryReceipt | undefined;
  for (; index <= more.length; index += 1) {
    if (index > place.posted) {
      await (input.sleep ?? sleep)(ROUTINE_LIMITS.postSpacingMs);
      ({ rendered: content, textOnly } = postAt(index));
      payload = payloadFor(postedAs);
    }
    let response: ChatPostMessageResponse;
    let rateLimitRetries = 0;
    while (true) {
      // Never post past the claim's lease.
      if (!input.notice && now() + ROUTINE_SLACK_TIMEOUT_MS > claimedAt + ROUTINE_LIMITS.deliveryLeaseMs) {
        await releaseUnposted('delivery_lease_lapsed');
        throw new RoutineDeliveryDeferredError('lease_lapsed');
      }
      try {
        response = await poster.chat.postMessage(payload);
        break;
      } catch (error) {
        // Today's post is gone and nothing was posted: try the next, then the top level.
        if (dayThreads.length && slackPlatformErrorCode(error) === 'thread_not_found') {
          dayThreads.shift();
          payload = payloadFor(postedAs);
          continue;
        }
        if (respeak && BOT_NOT_THERE_ERRORS.has(slackPlatformErrorCode(error) ?? '')) {
          const speakAgain = respeak;
          respeak = undefined;
          let fresh: RoutineRuntimeAccess;
          try {
            fresh = await speakAgain();
          } catch (refusal) {
            await releaseUnposted('delivery_speaker_refused');
            throw refusal;
          }
          payload = payloadFor(fresh);
          poster = routineSlackClient(fresh);
          postedAs = fresh;
          continue;
        }
        if (textOnly && definiteContentRejection(error)) {
          // Nothing was posted, so the text alone goes once under the same claim.
          console.warn('[chickpea] Slack refused a scheduled post for its content; posting its text alone', JSON.stringify({
            code: slackCode(slackPlatformErrorCode(error) ?? slackErrorCode(error)),
          }));
          content = textOnly.rendered;
          textOnly = undefined;
          payload = payloadFor(postedAs);
          continue;
        }
        const retryAfterMs = slackRateLimitRetryAfterMs(error);
        if (retryAfterMs !== undefined &&
            rateLimitRetries < ROUTINE_LIMITS.deliveryRateLimitMaxRetries &&
            retryAfterMs <= ROUTINE_LIMITS.deliveryRateLimitMaxRetryAfterMs &&
            now() + retryAfterMs + ROUTINE_SLACK_TIMEOUT_MS <= Math.min(
              Number.isSafeInteger(input.run.deadlineAt)
                ? input.run.deadlineAt
                : claimedAt + ROUTINE_LIMITS.deliveryLeaseMs,
              claimedAt + ROUTINE_LIMITS.deliveryLeaseMs,
            )) {
          rateLimitRetries += 1;
          await (input.sleep ?? sleep)(retryAfterMs);
          continue;
        }
        return rejectDelivery(error);
      }
    }
    const channelId = typeof response.channel === 'string' ? response.channel : undefined;
    const messageTs = typeof response.ts === 'string' ? response.ts : undefined;
    if (!response.ok) return rejectDelivery(response);
    if (!response.ok || channelId !== input.routine.channelId || !messageTs) {
      await lifecycle?.afterDelivery({
        attemptId: workAttemptId,
        outcome: 'unknown',
        safeFailureCode: 'delivery_receipt_incomplete',
      });
      await recordFailedDelivery(input, 'unknown', now());
      throw new RoutineRuntimeError(
        'delivery_unknown',
        'Slack delivery returned an incomplete receipt; Chickpea did not retry it.',
      );
    }
    const asTextOnly = content !== postAt(index).rendered;
    // The post is in Slack whether or not its receipt is kept, so the record takes it either way.
    try {
      if (more.length) {
        await recordRoutineDeliveryPost(input, lifecycle, workAttemptId, { index, channelId, messageTs, threadTs: threadTs() }, now);
        receipt ??= { channelId, messageTs };
      } else {
        receipt = await recordRoutineDelivered(input, workAttemptId, { channelId, messageTs, threadTs: threadTs() }, now);
      }
    } finally {
      await recordRoutinePost(input.threadRecord, { workspaceId: input.routine.workspaceId, destination: { threadTs: threadTs() } }, input.access.config.agentId, {
        channelId, messageTs, ...(index === 0 ? { text: input.approvedOutput, ...input.recordedPost } : { text: more[index - 1]!.text }),
        ...(asTextOnly ? { text: postAt(index).textOnly!.text } : {}),
      });
      await routeRoutineThread(input.threadRecord, input.routine, postedAs.config.agent, { messageTs, threadTs: threadTs() });
    }
    if (index === 0) lifecycle = undefined;
    await postAt(index).afterDelivered?.({
      messageTs, client: poster, access: postedAs, textOnly: asTextOnly,
      ...routinePostSteps(typeof content === 'string' ? undefined : content.blocks),
      ...(dayThreads[0] ? { dayThreadTs: dayThreads[0] } : {}),
    });
  }
  return receipt!;
}

/** The Agent's name and picture on a post from Chickpea's bot; an Agent app's own bot carries its own, and its token never takes a persona. */
function routinePersona(access: RoutineRuntimeAccess): { username?: string; icon_url?: string } {
  if (access.speaker?.kind === 'own_bot') return {};
  const agentAvatarUrl = agentAvatarUrlForPresentation(access.config.agent, access.publicUrl, access.avatarInstallationId);
  return { username: access.config.agent.name, ...(agentAvatarUrl ? { icon_url: agentAvatarUrl } : {}) };
}

/**
 * A post a run made under its Agent's name goes in its thread's record as
 * the Agent's own message, as a Slack turn's replies do. Slack's copy has
 * no author user, so a reply turn that reads it from Slack takes it for an
 * outside app's, and one on the shared app, whose read the run may have
 * just spent, does not see it at all. A top-level post roots the thread its
 * replies start. The row is keyed by the message: writing it again replaces
 * it. The post stands whether or not the record takes it.
 */
export async function recordRoutinePost(
  record: RoutineThreadRecord | undefined,
  routine: { workspaceId: string; destination: { threadTs?: string | undefined } },
  agentId: string,
  post: SlackPublicDelivery & { channelId: string },
): Promise<void> {
  if (!record) return;
  try {
    const installation = await record.getWorkspaceInstallation(routine.workspaceId);
    if (!installation) return;
    await recordDeliveredSlackAgentMessage(
      record,
      {
        workspaceId: routine.workspaceId,
        channelId: post.channelId,
        threadTs: routine.destination.threadTs ?? post.messageTs,
      },
      { runtimeContract: installation.runtimeContract, agentId },
      post,
    );
  } catch (error) {
    console.warn('[chickpea] routine post not recorded in its thread', JSON.stringify({
      errorName: errorKind(error),
    }));
  }
}

/**
 * A top-level Channel post, a result or a notice, roots a thread its Agent
 * owns, as the Agent's reply to a mention does: a reply typed under it
 * reaches the Agent, which answers it or only reacts. A post in a saved
 * thread or under today's post (`threadTs`) leaves that thread alone. The
 * post stands whether or not the route is kept.
 */
export async function routeRoutineThread(
  record: RoutineThreadRecord | undefined,
  routine: Pick<RoutineDefinition, 'workspaceId' | 'channelId' | 'destination'>,
  agent: Pick<CustomAgentConfig, 'id' | 'revision' | 'configurationGeneration'>,
  post: { messageTs: string; threadTs: string | undefined },
): Promise<void> {
  if (!record || routine.destination.kind !== 'channel' || post.threadTs) return;
  try {
    await record.putAgentThreadRoute({
      workspaceId: routine.workspaceId,
      channelId: routine.channelId,
      threadTs: post.messageTs,
      agentId: agent.id,
      agentGeneration: agent.configurationGeneration ?? agent.revision,
      ownerIncarnation: 1,
    }, 0);
  } catch (error) {
    console.warn('[chickpea] scheduled post thread not routed to its Agent', JSON.stringify({
      errorName: errorKind(error),
    }));
  }
}

async function recordRoutineDelivered(
  input: Pick<ClaimedRoutineMessageInput, 'store' | 'run' | 'changeKeyHash' | 'workLifecycle' | 'notice'>,
  workAttemptId: string | undefined,
  { channelId, messageTs, threadTs }: { channelId: string; messageTs: string; threadTs: string | undefined },
  now: () => number,
): Promise<RoutineDeliveryReceipt> {
  try {
    await (input.notice
      ? input.store.recordNoticeDelivery({ occurrenceId: input.run.id, outcome: 'delivered', at: now(), channelId, messageTs })
      : input.store.recordDelivery({
          occurrenceId: input.run.id,
          outcome: 'delivered',
          at: now(),
          channelId,
          messageTs,
          ...(threadTs ? { threadTs } : {}),
          changeKeyHash: input.changeKeyHash,
        }));
    await input.workLifecycle?.afterDelivery({
      attemptId: workAttemptId,
      outcome: 'delivered',
      deliveryRef: `slack:${channelId}:${messageTs}`,
    });
  } catch {
    await input.workLifecycle?.afterDelivery({
      attemptId: workAttemptId,
      outcome: 'unknown',
      safeFailureCode: 'delivery_receipt_persist_unknown',
    });
    // The post is in Slack: the run reads it back once its lease ends.
    throw new RoutineRuntimeError(
      'delivery_unknown',
      'The Slack result was posted but its receipt could not be recorded.',
    );
  }
  return { channelId, messageTs };
}

/**
 * One post of a run with several, kept under its claim; the last makes the
 * run delivered. A write whose answer was lost is read once before the post
 * counts as unknown, and read back later.
 */
async function recordRoutineDeliveryPost(
  input: Pick<ClaimedRoutineMessageInput, 'store' | 'run' | 'changeKeyHash'>,
  lifecycle: ShadowWorkLifecycle | undefined,
  workAttemptId: string | undefined,
  post: { index: number; channelId: string; messageTs: string; threadTs: string | undefined },
  now: () => number,
): Promise<void> {
  const { index, channelId, messageTs, threadTs } = post;
  try {
    await input.store.recordDeliveryPost({
      occurrenceId: input.run.id, at: now(), index, channelId, messageTs,
      ...(index === 0 && threadTs ? { threadTs } : {}),
      changeKeyHash: input.changeKeyHash,
    });
  } catch {
    const kept = await input.store.getRun(input.run.id).then(
      (run) => run?.deliveryPosts?.posted[index] === messageTs,
      () => false,
    );
    if (!kept) {
      await lifecycle?.afterDelivery({
        attemptId: workAttemptId,
        outcome: 'unknown',
        safeFailureCode: 'delivery_receipt_persist_unknown',
      });
      throw new RoutineRuntimeError(
        'delivery_unknown',
        'The Slack result was posted but its receipt could not be recorded.',
      );
    }
  }
  await lifecycle?.afterDelivery({
    attemptId: workAttemptId,
    outcome: 'delivered',
    deliveryRef: `slack:${channelId}:${messageTs}`,
  });
}

export async function deliverRoutineRecoveryNotice(
  input: {
    store: RoutineStore;
    run: RoutineRun;
    routine: RoutineDefinition;
    access: RoutineRuntimeAccess;
    /** The pending record this posts for. The run's own, unless named. */
    noticeId?: string;
    now?: () => number;
  },
  client: WebClient = input.access.client ?? createRoutineSlackClient(requiredRoutineBotToken(input.access)),
): Promise<RoutineRecoveryDeliveryOutcome> {
  const destination = input.routine.destination;
  if (destination.kind === 'direct_thread' && !input.access.actorSlackUserId) {
    return 'superseded';
  }
  const now = input.now ?? Date.now;
  const noticeId = input.noticeId ?? input.run.id;
  const claimed = await input.store.claimRecoveryDelivery({
    occurrenceId: noticeId,
    at: now(),
  });
  if (claimed !== 'claimed') return 'superseded';
  const recovery = await input.store.getRecoveryDelivery(noticeId);
  if (!recovery) return 'superseded';

  if (destination.kind === 'direct_thread') {
    let openResponse: Awaited<ReturnType<WebClient['conversations']['open']>>;
    try {
      openResponse = await client.conversations.open({ users: input.access.actorSlackUserId! });
    } catch (error) {
      const outcome = slackPlatformErrorCode(error) ? 'definitive_failure' : 'unknown';
      await recordRecoveryOutcome(input.store, noticeId, outcome, now());
      return outcome;
    }
    const opened = openResponse.channel && typeof openResponse.channel === 'object'
      ? openResponse.channel as Record<string, unknown>
      : undefined;
    if (!openResponse.ok || !opened || opened.id !== destination.conversationId ||
        opened.is_mpim === true || opened.is_im !== true) {
      await recordRecoveryOutcome(input.store, noticeId, 'definitive_failure', now());
      return 'definitive_failure';
    }
  }

  const channelId = destination.kind === 'direct_thread'
    ? destination.conversationId
    : destination.channelId;
  let response: ChatPostMessageResponse;
  try {
    response = await client.chat.postMessage({
      channel: channelId,
      text: input.routine.triggerKind === 'event'
        ? (await import('./notice-copy.ts')).eventPauseNotice(recovery.failureClass, input.routine.name)
        : routinePauseNotice(recovery.failureClass, destination.kind),
      ...(input.access.speaker?.kind === 'own_bot' ? {} : { username: 'Chickpea' }),
      unfurl_links: false,
      unfurl_media: false,
    });
  } catch (error) {
    const outcome = slackPlatformErrorCode(error) ? 'definitive_failure' : 'unknown';
    await recordRecoveryOutcome(input.store, noticeId, outcome, now());
    return outcome;
  }
  const deliveredChannelId = typeof response.channel === 'string' ? response.channel : undefined;
  const messageTs = typeof response.ts === 'string' ? response.ts : undefined;
  if (response.ok && deliveredChannelId === channelId && messageTs) {
    await recordRecoveryOutcome(input.store, noticeId, 'accepted', now(), messageTs);
    return 'accepted';
  }
  const outcome = slackPlatformErrorCode(response) ? 'definitive_failure' : 'unknown';
  await recordRecoveryOutcome(input.store, noticeId, outcome, now());
  return outcome;
}

export function renderRoutineDelivery(
  message: string,
  footer: SlackReplyFooter,
  /** The table and display components that ride with the post, as with a reply's last message. */
  extras?: RenderedSlackReplyExtras,
): RenderedSlackMessage {
  // Beside closing blocks, the fallback text is drawn from this text as given: keys are taken out first, as a reply's are.
  return renderSlackReplyPart(canonicalSlackReplyText(message, 'markdown'), 'markdown', {
    footer: { ...footer, includeConfigureLink: false, scheduled: true },
    ...slackReplyClosingExtras(extras),
  });
}

function appendRoutineRunContext(
  rendered: RenderedSlackMessage,
  routine: Pick<RoutineDefinition, 'id' | 'timezone'>,
  run: Pick<RoutineRun, 'scheduledFor' | 'triggerSource'>,
  publicUrl: string | undefined,
  agentId: string | undefined,
  privateDestination = false,
): RenderedSlackMessage {
  return {
    ...rendered,
    blocks: [
      ...(rendered.blocks ?? []),
      {
        type: 'context',
        elements: [{
          type: 'mrkdwn',
          text: routineRunContext(routine, run, publicUrl, agentId, privateDestination),
        }],
      },
    ],
  };
}

function routineRunContext(
  routine: Pick<RoutineDefinition, 'id' | 'timezone'>,
  run: Pick<RoutineRun, 'scheduledFor' | 'triggerSource'>,
  publicUrl: string | undefined,
  agentId: string | undefined,
  privateDestination = false,
): string {
  const scheduled = formatScheduledTime(run.scheduledFor, routine.timezone);
  if (run.triggerSource === 'event') return `Started by an event ${scheduled}`;
  if (privateDestination) return `Scheduled ${scheduled}`;
  const adminBase = buildSlackAdminUrl(publicUrl);
  if (!adminBase || !agentId) return `Scheduled ${scheduled}`;
  const detail = new URL(adminBase);
  detail.pathname = `/admin/agents/${encodeURIComponent(agentId)}`;
  detail.search = '?tab=schedules';
  return `Scheduled ${scheduled} · <${detail.toString()}|View schedule>`;
}

export function formatScheduledTime(timestamp: number, timezone: string): string {
  try {
    return new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      timeZoneName: 'short',
    }).format(timestamp).replace(/, (?=\d{1,2}:\d{2})/, ' at ');
  } catch {
    return new Date(timestamp).toISOString();
  }
}

function routineReplyFooter(
  access: RoutineRuntimeAccess,
  routine: RoutineDefinition,
): SlackReplyFooter {
  return {
    agentName: access.config.agent.name,
    modelLabel: access.config.model,
    agentId: access.config.agentId,
    publicUrl: access.publicUrl,
    ...(routine.destination.kind === 'direct_thread' ? { includeConfigureLink: false } : {}),
    ...(routine.triggerKind === 'event' ? { startedByEvent: true } : {}),
  };
}

function createRoutineSlackClient(botToken: string): WebClient {
  return createSlackWebClient(botToken, { rejectRateLimitedCalls: true, timeoutMs: ROUTINE_SLACK_TIMEOUT_MS });
}

function requiredRoutineBotToken(access: RoutineRuntimeAccess): string {
  if (!access.botToken) throw new RoutineRuntimeError(
    'credential_unavailable',
    'The Slack connection is unavailable for this routine.',
  );
  return access.botToken;
}

async function recordFailedDelivery(
  input: Pick<ClaimedRoutineMessageInput, 'store' | 'run' | 'notice'>,
  outcome: 'unknown' | 'failed',
  at: number,
  failureClass?: RoutineDeliveryFailureClass,
): Promise<void> {
  try {
    await (input.notice
      ? input.store.recordNoticeDelivery({ occurrenceId: input.run.id, outcome, at })
      : input.store.recordDelivery({
          occurrenceId: input.run.id,
          outcome,
          at,
          ...(failureClass ? { failureClass } : {}),
        }));
  } catch {
    // The outward attempt is already terminal. Never turn state-write failure
    // into a blind second Slack post.
  }
}

async function recordRecoveryOutcome(
  store: RoutineStore,
  occurrenceId: string,
  outcome: Exclude<RoutineRecoveryDeliveryOutcome, 'superseded'>,
  at: number,
  messageTs?: string,
): Promise<void> {
  try {
    await store.recordRecoveryDelivery({
      occurrenceId,
      outcome,
      at,
      ...(messageTs ? { messageTs } : {}),
    });
  } catch {
    // The durable claim prevents a second outward attempt even if its receipt
    // cannot be finalized.
  }
}

function slackErrorCode(error: unknown): unknown {
  return error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
}

function slackRateLimitRetryAfterMs(error: unknown): number | undefined {
  if (slackErrorCode(error) !== ErrorCode.RateLimitedError ||
      !error || typeof error !== 'object') return undefined;
  const retryAfter = (error as { retryAfter?: unknown }).retryAfter;
  if (typeof retryAfter !== 'number' || !Number.isFinite(retryAfter) || retryAfter <= 0) {
    return undefined;
  }
  return Math.ceil(retryAfter * 1_000);
}

function routinePauseNotice(
  failureClass: RoutineRecoveryDelivery['failureClass'],
  destinationKind: RoutineDefinition['destination']['kind'],
): string {
  if (destinationKind === 'channel') {
    return failureClass === 'consecutive_failures'
      ? CHANNEL_ROUTINE_CONSECUTIVE_FAILURE_NOTICE
      : CHANNEL_ROUTINE_UNKNOWN_OUTCOME_NOTICE;
  }
  return failureClass === 'direct_thread_unavailable'
    ? DIRECT_ROUTINE_RECOVERY_NOTICE
    : failureClass === 'consecutive_failures'
      ? DIRECT_ROUTINE_CONSECUTIVE_FAILURE_NOTICE
      : DIRECT_ROUTINE_UNKNOWN_OUTCOME_NOTICE;
}

function eligibleRecoveryNotice(
  routine: RoutineDefinition,
  notice: RoutineRecoveryDelivery,
  run: RoutineRun,
): boolean {
  return routine.triggerKind !== 'once' &&
    (notice.failureClass !== 'consecutive_failures' ||
      routine.state === 'paused' && routine.pausedReason === 'consecutive_failures' && routine.pausedAt === run.finishedAt) &&
    !(routine.destination.kind === 'channel' && notice.failureClass === 'direct_thread_unavailable');
}

async function settleRecoveryNoticeWithoutPosting(
  store: RoutineStore,
  occurrenceId: string,
  at: number,
): Promise<boolean> {
  let claim: Awaited<ReturnType<RoutineStore['claimRecoveryDelivery']>>;
  try {
    claim = await store.claimRecoveryDelivery({ occurrenceId, at });
  } catch {
    await store.deferRecoveryDelivery({ occurrenceId, at }).catch(() => undefined);
    return false;
  }
  if (claim !== 'claimed') return false;
  try {
    await store.recordRecoveryDelivery({
      occurrenceId,
      outcome: 'definitive_failure',
      at,
    });
    return true;
  } catch {
    // A claimed cleanup cannot block the pending queue. Maintenance settles a
    // stale ambiguous claim to unknown without another outward attempt.
    return false;
  }
}

function sleep(delayMs: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, delayMs));
}

function classifyRoutineSlackRejection(
  error: unknown,
  code: string | undefined,
  destination: RoutineDefinition['destination']['kind'],
): RoutineDeliveryFailureClass {
  if (slackErrorCode(error) === ErrorCode.RateLimitedError || code === 'ratelimited') return 'slack_rate_limited';
  if (code === 'web_conversation_reference') return 'result_invalid';
  if (code && (UNAVAILABLE_DESTINATION_ERRORS.has(code) ||
      destination === 'direct_thread' && DEFINITIVE_DIRECT_THREAD_ERRORS.has(code))) {
    return destination === 'direct_thread' ? 'direct_thread_unavailable' : 'channel_destination_unavailable';
  }
  return 'delivery_unknown';
}

export function routineDeliveryFailure(failureClass: RoutineDeliveryFailureClass): RoutineRuntimeError {
  const messages: Record<RoutineDeliveryFailureClass, string> = {
    direct_thread_unavailable: 'The private routine thread could not receive a reply.',
    channel_destination_unavailable: 'The scheduled destination channel could not receive a reply. Restore access before resuming.',
    slack_rate_limited: 'Slack rate-limited the routine result after a bounded retry.',
    result_invalid: 'The routine result was not safe to deliver.',
    delivery_unknown: 'Slack delivery may have completed but could not be confirmed; Chickpea did not retry it.',
  };
  return new RoutineRuntimeError(failureClass, messages[failureClass]);
}

function slackPlatformErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const record = error as Record<string, unknown>;
  if (typeof record.error === 'string') return record.error;
  const data = record.data;
  if (data && typeof data === 'object' && typeof (data as { error?: unknown }).error === 'string') {
    return (data as { error: string }).error;
  }
  return undefined;
}
