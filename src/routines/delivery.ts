import { ErrorCode, WebClient, type ChatPostMessageResponse } from '@slack/web-api';

import { isCloudflareTarget } from '../config/runtime-target.ts';
import type { PlatformEnv } from '../config/state-backend.ts';
import type { ConfigStore } from '../config/store.ts';
import {
  recordDeliveredSlackAgentMessage,
  recordedArtifactFiles,
  type SlackPublicDelivery,
} from '../slack/public-context.ts';
import {
  appendSlackReplyFooter,
  buildSlackAdminUrl,
  canonicalSlackReplyText,
  escapeSlackControlCharacters,
  renderSlackArtifactMessage,
  renderSlackMessage,
  type RenderedSlackMessage,
  type SlackReplyFooter,
} from '../slack/message-format.ts';
import { ROUTINE_LIMITS } from './limits.ts';
import { routineReportDate } from './report-date.ts';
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
  type SlackArtifactReceipt,
} from '../slack/artifact-receipts.ts';
import type { SlackFileTransport } from '../slack/file-transport.ts';
import { ARTIFACT_UNDELIVERED_NOTE } from '../slack/web-client-presenter.ts';
import type { SlackStateStore } from '../slack/claim-store.ts';
import {
  renderSlackReplyPart,
  slackReplyClosingExtras,
  type RenderedSlackReplyExtras,
} from '../slack/reply-continuations.ts';
import { surfaceMessenger, type UiSurfaceMessenger } from '../slack/ui/host-surfaces.ts';
import { isDisplaySurface } from '../slack/ui/surface.ts';
import { definiteContentRejection } from '../slack/agent-view-presentation.ts';
import type { SlackReadGate } from '../slack/read-budget.ts';
import type { RoutinePostComponents } from './post-components.ts';
import type { RoutinePostPlace } from './day-post.ts';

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
 * (recordRoutinePost). A top-level post with buttons also routes its thread
 * to the Agent (recordRoutinePostSurfaces).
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
  let settled = 0;
  for (const notice of pending) {
    const run = await input.store.getRun(notice.occurrenceId);
    const routine = run ? await input.store.getRoutine(run.routineId) : undefined;
    if (!run || !routine || !eligibleRecoveryNotice(routine, notice)) {
      if (await settleRecoveryNoticeWithoutPosting(
        input.store,
        notice.occurrenceId,
        (dependencies.now ?? Date.now)(),
      )) settled += 1;
      continue;
    }
    try {
      const access = await (dependencies.resolveAccess ?? resolveRoutineRuntimeAccess)(
        run,
        routine,
        input.env,
      );
      const outcome = await deliverRoutineRecoveryNotice({
        store: input.store,
        run,
        routine,
        access,
      }, access.client);
      if (outcome !== 'superseded') {
        settled += 1;
      } else {
        const current = await input.store.getRecoveryDelivery(notice.occurrenceId);
        if (current?.status === 'pending' && current.claimedAt === null) {
          await input.store.deferRecoveryDelivery({
            occurrenceId: notice.occurrenceId,
            at: (dependencies.now ?? Date.now)(),
          });
        }
      }
    } catch {
      // Access is resolved before claiming the notice, so a transient preflight
      // failure stays pending for a later scheduled heartbeat. Moving it to the
      // back prevents one unavailable identity from starving newer notices.
      await input.store.deferRecoveryDelivery({
        occurrenceId: notice.occurrenceId,
        at: (dependencies.now ?? Date.now)(),
      }).catch(() => undefined);
    }
  }
  return { scanned: pending.length, settled };
}

/**
 * One at-most-once Slack delivery of a routine result. Ambiguous transport
 * failures are never retried; a post whose components Slack refuses for good
 * posts once more as its text alone. Privately completed files for this destination
 * appear through labeled permalinks in the same customized result message.
 * Undefined when the result matches the report date's latest post and
 * nothing is posted (see deliverRoutineSlackMessage).
 */
export async function deliverRoutineResult(
  input: {
    store: RoutineStore;
    run: RoutineRun;
    routine: RoutineDefinition;
    access: RoutineRuntimeAccess;
    message: string;
    changeKeyHash: string | null;
    artifacts?: readonly SlackArtifactReceipt[];
    workLifecycle?: ShadowWorkLifecycle;
    threadRecord?: RoutineThreadRecord;
    respeak?: () => Promise<RoutineRuntimeAccess>;
    now?: () => number;
    sleep?: (delayMs: number) => Promise<void>;
    fileTransport?: SlackFileTransport;
    /** The run's cards, chart, details, table and buttons, and the store their surfaces are kept in. */
    components?: { value: RoutineResultComponentsV1; state: () => SlackStateStore };
    beforePost?: () => Promise<void>;
    readGate?: () => SlackReadGate;
  },
  client: WebClient = input.access.client ?? createRoutineSlackClient(requiredRoutineBotToken(input.access)),
): Promise<RoutineDeliveryReceipt | undefined> {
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
  const post = await routinePostComponents(input, message, completedFiles.length > 0);
  const rendered = completedFiles.length > 0
    ? renderSlackArtifactMessage(message, 'markdown', {
      ...footer,
      includeConfigureLink: false,
      scheduled: true,
    }, completedFiles, post?.extras?.fallbackText || undefined)
    : renderRoutineDelivery(message, footer, post?.extras);
  const approvedOutput = canonicalSlackReplyText(input.message, 'markdown');
  const surfaceState = input.components?.state;
  return deliverRoutineSlackMessage({
    ...input,
    approvedOutput,
    // As a reply's record does: the note on a file Slack did not take, and the files it shares.
    recordedPost: { text: canonicalSlackReplyText(message, 'markdown'), ...recordedArtifactFiles(completedFiles) },
    unfurlArtifacts: completedFiles.length > 0,
    // What the refused components said rides in the text, as it does beside files.
    ...(completedFiles.length === 0 && post?.extras
      ? { textOnly: renderRoutineDelivery(
          post.extras.fallbackText ? `${message}\n\n${post.extras.fallbackText}` : message, footer,
        ) }
      : {}),
    ...(post?.surfaces.length && surfaceState
      ? {
          afterDelivered: async (posted: RoutinePosted) => {
            // A post Slack refused carried the display components; what posts under it still stands.
            const surfaces = posted.textOnly ? post.surfaces.filter(({ spec }) => !isDisplaySurface(spec)) : post.surfaces;
            if (!surfaces.length) return;
            await (await import('./post-components.ts')).recordRoutinePostSurfaces({
              state: surfaceState(),
              ...(input.threadRecord ? { routes: input.threadRecord } : {}),
              run: input.run,
              routine: input.routine,
              agent: posted.access.config.agent,
              surfaces,
              messageTs: posted.messageTs,
              ...(posted.dayThreadTs ? { threadTs: posted.dayThreadTs } : {}),
              messenger: (threadTs) => routineSurfaceMessenger(posted, input.routine.channelId, threadTs),
              answerText: message,
            });
          },
        }
      : {}),
  }, rendered, client);
}

/**
 * The post's components, when the run has a runs-as member to answer its
 * questions. A component that cannot be compiled leaves the post its text.
 */
async function routinePostComponents(
  input: Parameters<typeof deliverRoutineResult>[0],
  message: string,
  withFiles: boolean,
): Promise<RoutinePostComponents | undefined> {
  const requesterUserId = input.access.actorSlackUserId;
  if (!input.components || !requesterUserId) return undefined;
  const { prepareRoutinePostComponents } = await import('./post-components.ts');
  try {
    return prepareRoutinePostComponents({
      components: input.components.value,
      run: input.run,
      routine: input.routine,
      agentId: input.access.config.agentId,
      requesterUserId,
      message,
      withFiles,
      now: (input.now ?? Date.now)(),
    });
  } catch {
    console.warn('[chickpea] scheduled post components were not compiled; the post carries its text');
    return undefined;
  }
}

/** Posts in the post's thread, and edits there, as the bot and persona that posted it. */
function routineSurfaceMessenger(posted: RoutinePosted, channel: string, threadTs: string): UiSurfaceMessenger {
  return {
    async post(rendered) {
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

export async function deliverRoutineFailureNotice(
  input: {
    store: RoutineStore;
    run: RoutineRun;
    routine: RoutineDefinition;
    access: RoutineRuntimeAccess;
    publicError: string;
    workLifecycle?: ShadowWorkLifecycle;
    threadRecord?: RoutineThreadRecord;
    readGate?: () => SlackReadGate;
    now?: () => number;
    sleep?: (delayMs: number) => Promise<void>;
  },
  client: WebClient = input.access.client ?? createRoutineSlackClient(requiredRoutineBotToken(input.access)),
): Promise<RoutineDeliveryReceipt | undefined> {
  const direct = input.routine.destination.kind === 'direct_thread';
  const text = [
    `⚠️ **Routine needs attention**`,
    `**${escapeSlackControlCharacters(input.routine.name)}**`,
    '',
    escapeSlackControlCharacters(input.publicError),
    ...(input.routine.state === 'paused'
      ? [direct
          ? 'Automatic scheduling is paused until you review and resume it in this DM.'
          : 'Automatic scheduling is paused until a channel member reviews and resumes it.']
      : input.routine.state === 'disabled'
        ? [direct
            ? 'This routine was disabled because its current private scheduling authority is no longer eligible.'
            : 'This routine was disabled because its current channel authority is no longer eligible.']
        : []),
  ].join('\n');
  return deliverRoutineSlackMessage(
    { ...input, changeKeyHash: null, approvedOutput: canonicalSlackReplyText(text, 'markdown') },
    routineNotice(text, input.routine, input.run, input.access),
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
  /** Fresh access, for one more post when the Agent's own bot is no longer there. */
  respeak?: () => Promise<RoutineRuntimeAccess>;
  /**
   * The post without its components, sent once in its place when Slack
   * refuses its content for good, as a live reply recovers.
   */
  textOnly?: RenderedSlackMessage;
  /** Once Slack confirmed the post and its receipt is kept. It must not throw: the post stands. */
  afterDelivered?: (posted: RoutinePosted) => Promise<void>;
  /** Once the run will post, just before it does: never for a post that changed nothing. */
  beforePost?: () => Promise<void>;
  /** The workspace's Slack history budget, for reading back an earlier attempt. Absent: unpaced. */
  readGate?: () => SlackReadGate;
  now?: () => number;
  sleep?: (delayMs: number) => Promise<void>;
}

/** A post Slack confirmed, with the client and access that posted it. */
export interface RoutinePosted {
  messageTs: string;
  client: WebClient;
  access: RoutineRuntimeAccess;
  /** Slack refused the post's content, so its text alone was posted in its place. */
  textOnly: boolean;
  /** The report date's post this one replied under. */
  dayThreadTs?: string;
}

/** The client a routine posts with: its access's own, or one for its bot token. */
export function routineSlackClient(access: RoutineRuntimeAccess): WebClient {
  return access.client ?? createRoutineSlackClient(requiredRoutineBotToken(access));
}

/** Another run of the routine holds a delivery lease on the same report date: try again once it settles. */
export class RoutineDeliveryBusyError extends Error {
  constructor() {
    super('Another run of this routine is posting for the same report date.');
    this.name = 'RoutineDeliveryBusyError';
  }
}

/** The metadata every scheduled post carries, so a later run can find it in Slack. */
export const SCHEDULED_POST_EVENT_TYPE = 'chickpea_scheduled_post';
const READ_BACK_UNAVAILABLE_ERROR =
  "Chickpea could not confirm whether today's earlier post from this schedule reached Slack, so it did not post this result.";

/**
 * At most one top-level post per schedule, destination and report date; a
 * later run that day replies in its thread (placeRoutinePost). Undefined when
 * nothing was posted because nothing changed.
 */
export async function deliverRoutineSlackMessage(
  input: ClaimedRoutineMessageInput,
  message: string | RenderedSlackMessage,
  client: WebClient,
): Promise<RoutineDeliveryReceipt | undefined> {
  const now = input.now ?? Date.now;
  const claimedAt = await claimRoutineDelivery(input.store, input.run.id, now);
  const reportDate = routineReportDate(input.routine.timezone, input.run.scheduledFor);
  let place: RoutinePostPlace;
  try {
    place = await (await import('./day-post.ts')).placeRoutinePost(input, client, reportDate);
  } catch (error) {
    // Nothing was posted: a later attempt claims again instead of waiting out the lease.
    await input.store.releaseDelivery({ occurrenceId: input.run.id }).catch(() => undefined);
    throw error;
  }
  if (place.kind === 'unchanged') {
    await input.store.releaseDelivery({ occurrenceId: input.run.id });
    return undefined;
  }
  return postClaimedRoutineMessage(input, message, client, claimedAt, reportDate, place);
}

async function claimRoutineDelivery(
  store: RoutineStore,
  occurrenceId: string,
  now: () => number,
): Promise<number> {
  const claimedAt = now();
  const claimed = await store.claimDelivery({
    occurrenceId,
    at: claimedAt,
    leaseUntil: claimedAt + ROUTINE_LIMITS.deliveryLeaseMs,
  });
  if (claimed === 'busy') throw new RoutineDeliveryBusyError();
  if (claimed !== 'claimed') {
    throw new RoutineRuntimeError(
      'delivery_unknown',
      'The routine result already has a delivery attempt that requires inspection.',
    );
  }
  return claimedAt;
}

async function postClaimedRoutineMessage(
  input: ClaimedRoutineMessageInput,
  message: string | RenderedSlackMessage,
  client: WebClient,
  claimedAt: number,
  reportDate: string,
  place: Exclude<RoutinePostPlace, { kind: 'unchanged' }>,
): Promise<RoutineDeliveryReceipt> {
  const now = input.now ?? Date.now;
  let content = message;
  let textOnly = input.textOnly;
  const dayThreadTs = place.kind === 'post' ? place.dayThreadTs : undefined;
  const threadTs = dayThreadTs ?? input.routine.destination.threadTs;
  const payloadFor = (access: RoutineRuntimeAccess) => ({
    channel: input.routine.channelId,
    ...(threadTs ? { thread_ts: threadTs } : {}),
    ...(typeof content === 'string' ? { text: content } : content),
    ...routinePersona(access),
    unfurl_links: input.unfurlArtifacts === true,
    unfurl_media: input.unfurlArtifacts === true,
    metadata: {
      event_type: SCHEDULED_POST_EVENT_TYPE,
      event_payload: { schedule_id: input.routine.id, run_id: input.run.id, report_date: reportDate },
    },
  });
  let payload = payloadFor(input.access);
  if (place.kind === 'post') await input.beforePost?.();
  const workAttemptId = await input.workLifecycle?.beforeDelivery({
    method: 'slack_chat_post_message',
    approvedOutput: input.approvedOutput,
    renderedPayload: JSON.stringify({ method: 'slack_chat_post_message', payload }),
  });
  if (place.kind === 'unconfirmed') {
    await recordFailedDelivery(input.store, input.run.id, 'unknown', now(), 'delivery_unknown');
    await input.workLifecycle?.afterDelivery({
      attemptId: workAttemptId,
      outcome: 'unknown',
      safeFailureCode: 'delivery_readback_unavailable',
    });
    throw new RoutineRuntimeError('delivery_unknown', READ_BACK_UNAVAILABLE_ERROR);
  }

  const rejectDelivery = async (failureClass: RoutineDeliveryFailureClass): Promise<never> => {
    const outcome = failureClass === 'delivery_unknown' ? 'unknown' : 'failed';
    await recordFailedDelivery(input.store, input.run.id, outcome, now(), failureClass);
    await input.workLifecycle?.afterDelivery({
      attemptId: workAttemptId,
      outcome,
      ...(outcome === 'failed' ? { terminalDisposition: 'failed' as const } : {}),
      safeFailureCode: failureClass,
    });
    throw routineDeliveryFailure(failureClass);
  };

  let response: ChatPostMessageResponse;
  let rateLimitRetries = 0;
  let poster = client;
  let postedAs = input.access;
  let respeak = input.access.speaker?.kind === 'own_bot' ? input.respeak : undefined;
  while (true) {
    try {
      response = await poster.chat.postMessage(payload);
      break;
    } catch (error) {
      if (respeak && BOT_NOT_THERE_ERRORS.has(slackPlatformErrorCode(error) ?? '')) {
        const fresh = await respeak().catch(() => undefined);
        respeak = undefined;
        if (fresh) {
          payload = payloadFor(fresh);
          poster = routineSlackClient(fresh);
          postedAs = fresh;
          continue;
        }
      }
      if (textOnly && definiteContentRejection(error)) {
        // Nothing was posted, so the text alone goes once under the same claim.
        console.warn('[chickpea] Slack refused a scheduled post for its content; posting its text alone', JSON.stringify({
          code: slackPlatformErrorCode(error) ?? slackErrorCode(error),
        }));
        content = textOnly;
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
      return rejectDelivery(classifyRoutineSlackRejection(error, input.routine.destination.kind));
    }
  }
  const channelId = typeof response.channel === 'string' ? response.channel : undefined;
  const messageTs = typeof response.ts === 'string' ? response.ts : undefined;
  if (!response.ok) return rejectDelivery(classifyRoutineSlackRejection(response, input.routine.destination.kind));
  if (!response.ok || channelId !== input.routine.channelId || !messageTs) {
    await input.workLifecycle?.afterDelivery({
      attemptId: workAttemptId,
      outcome: 'unknown',
      safeFailureCode: 'delivery_receipt_incomplete',
    });
    await recordFailedDelivery(input.store, input.run.id, 'unknown', now());
    throw new RoutineRuntimeError(
      'delivery_unknown',
      'Slack delivery returned an incomplete receipt; Chickpea did not retry it.',
    );
  }
  // The post is in Slack whether or not its receipt is kept, so the record takes it either way.
  let receipt: RoutineDeliveryReceipt;
  try {
    receipt = await recordRoutineDelivered(input, workAttemptId, channelId, messageTs, now);
  } finally {
    const placed = dayThreadTs && input.routine.destination.kind === 'channel'
      ? { ...input.routine, destination: { ...input.routine.destination, threadTs: dayThreadTs } }
      : input.routine;
    await recordRoutinePost(input.threadRecord, placed, input.access.config.agentId, {
      channelId, messageTs, text: input.approvedOutput, ...input.recordedPost,
    });
  }
  await input.afterDelivered?.({
    messageTs, client: poster, access: postedAs, textOnly: content !== message,
    ...(dayThreadTs ? { dayThreadTs } : {}),
  });
  return receipt;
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
  routine: Pick<RoutineDefinition, 'workspaceId' | 'destination'>,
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
      errorName: error instanceof Error ? error.name : 'unknown',
    }));
  }
}

async function recordRoutineDelivered(
  input: Pick<ClaimedRoutineMessageInput, 'store' | 'run' | 'changeKeyHash' | 'workLifecycle'>,
  workAttemptId: string | undefined,
  channelId: string,
  messageTs: string,
  now: () => number,
): Promise<RoutineDeliveryReceipt> {
  try {
    await input.store.recordDelivery({
      occurrenceId: input.run.id,
      outcome: 'delivered',
      at: now(),
      channelId,
      messageTs,
      changeKeyHash: input.changeKeyHash,
    });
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
    throw new RoutineRuntimeError(
      'unknown_external_outcome',
      'The Slack result was posted but its receipt could not be recorded.',
    );
  }
  return { channelId, messageTs };
}

export async function deliverRoutineRecoveryNotice(
  input: {
    store: RoutineStore;
    run: RoutineRun;
    routine: RoutineDefinition;
    access: RoutineRuntimeAccess;
    now?: () => number;
  },
  client: WebClient = input.access.client ?? createRoutineSlackClient(requiredRoutineBotToken(input.access)),
): Promise<RoutineRecoveryDeliveryOutcome> {
  const destination = input.routine.destination;
  if (destination.kind === 'direct_thread' && !input.access.actorSlackUserId) {
    return 'superseded';
  }
  const now = input.now ?? Date.now;
  const claimed = await input.store.claimRecoveryDelivery({
    occurrenceId: input.run.id,
    at: now(),
  });
  if (claimed !== 'claimed') return 'superseded';
  const recovery = await input.store.getRecoveryDelivery(input.run.id);
  if (!recovery) return 'superseded';

  if (destination.kind === 'direct_thread') {
    let openResponse: Awaited<ReturnType<WebClient['conversations']['open']>>;
    try {
      openResponse = await client.conversations.open({ users: input.access.actorSlackUserId! });
    } catch (error) {
      const outcome = slackPlatformErrorCode(error) ? 'definitive_failure' : 'unknown';
      await recordRecoveryOutcome(input.store, input.run.id, outcome, now());
      return outcome;
    }
    const opened = openResponse.channel && typeof openResponse.channel === 'object'
      ? openResponse.channel as Record<string, unknown>
      : undefined;
    if (!openResponse.ok || !opened || opened.id !== destination.conversationId ||
        opened.is_mpim === true || opened.is_im !== true) {
      await recordRecoveryOutcome(input.store, input.run.id, 'definitive_failure', now());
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
      text: routinePauseNotice(recovery.failureClass, destination.kind),
      ...(input.access.speaker?.kind === 'own_bot' ? {} : { username: 'Chickpea' }),
      unfurl_links: false,
      unfurl_media: false,
    });
  } catch (error) {
    const outcome = slackPlatformErrorCode(error) ? 'definitive_failure' : 'unknown';
    await recordRecoveryOutcome(input.store, input.run.id, outcome, now());
    return outcome;
  }
  const deliveredChannelId = typeof response.channel === 'string' ? response.channel : undefined;
  const messageTs = typeof response.ts === 'string' ? response.ts : undefined;
  if (response.ok && deliveredChannelId === channelId && messageTs) {
    await recordRecoveryOutcome(input.store, input.run.id, 'accepted', now(), messageTs);
    return 'accepted';
  }
  const outcome = slackPlatformErrorCode(response) ? 'definitive_failure' : 'unknown';
  await recordRecoveryOutcome(input.store, input.run.id, outcome, now());
  return outcome;
}

export function renderRoutineDelivery(
  message: string,
  footer: SlackReplyFooter,
  /** The table and display components that ride with the post, as with a reply's last message. */
  extras?: RenderedSlackReplyExtras,
): RenderedSlackMessage {
  return renderSlackReplyPart(message, 'markdown', {
    footer: { ...footer, includeConfigureLink: false, scheduled: true },
    ...slackReplyClosingExtras(extras),
  });
}

function appendRoutineRunContext(
  rendered: RenderedSlackMessage,
  routine: Pick<RoutineDefinition, 'id' | 'timezone'>,
  run: Pick<RoutineRun, 'scheduledFor'>,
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
  run: Pick<RoutineRun, 'scheduledFor'>,
  publicUrl: string | undefined,
  agentId: string | undefined,
  privateDestination = false,
): string {
  const scheduled = formatScheduledTime(run.scheduledFor, routine.timezone);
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
  };
}

function createRoutineSlackClient(botToken: string): WebClient {
  const slackApiUrl = process.env.SLACK_API_URL;
  return new WebClient(botToken, {
    retryConfig: { retries: 0 },
    rejectRateLimitedCalls: true,
    timeout: ROUTINE_SLACK_TIMEOUT_MS,
    fetch: (request, init) => {
      const patched = isCloudflareTarget() && init?.redirect === 'error'
        ? { ...init, redirect: 'manual' as RequestRedirect }
        : init;
      return globalThis.fetch(request, patched);
    },
    ...(slackApiUrl ? { slackApiUrl } : {}),
  });
}

function requiredRoutineBotToken(access: RoutineRuntimeAccess): string {
  if (!access.botToken) throw new RoutineRuntimeError(
    'credential_unavailable',
    'The Slack connection is unavailable for this routine.',
  );
  return access.botToken;
}

async function recordFailedDelivery(
  store: RoutineStore,
  occurrenceId: string,
  outcome: 'unknown' | 'failed',
  at: number,
  failureClass?: RoutineDeliveryFailureClass,
): Promise<void> {
  try {
    await store.recordDelivery({
      occurrenceId,
      outcome,
      at,
      ...(failureClass ? { failureClass } : {}),
    });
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
): boolean {
  return routine.triggerKind === 'schedule' &&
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
  destination: RoutineDefinition['destination']['kind'],
): RoutineDeliveryFailureClass {
  const code = slackPlatformErrorCode(error);
  if (slackErrorCode(error) === ErrorCode.RateLimitedError || code === 'ratelimited') return 'slack_rate_limited';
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
