import { NamedError } from '../core-error.ts';
import { createHash } from 'node:crypto';

import type { WebClient } from '@slack/web-api';

import {
  SlackAgentViewPresentation,
  type SlackPresentationStatePort,
} from './agent-view-presentation.ts';
import {
  presentationHasTerminalOutcome,
  type SlackPresentationOwner,
  type SlackRunPresentationV3,
} from './run-presentations.ts';
import { slackClientMessageId } from './transport/message-id.ts';
import { isWebConversationId } from './web-conversation-id.ts';
import { webTurnAwaitsSupport } from './web-conversation-support.ts';
import { WebClientPresenter } from './web-client-presenter.ts';

interface SlackPresentationRepairDrainOptions {
  presentations: readonly SlackRunPresentationV3[];
  state: SlackPresentationStatePort;
  /**
   * The client that edits a run's messages: the bot its turn's stored speaker names. `owner` is who the run posted
   * as, and `channelId` the conversation the run answered in.
   */
  resolveClient(workspaceId: string, turnJobId: string, owner: SlackPresentationOwner, channelId: string): Promise<WebClient>;
  now?: () => number;
  onFailure?(presentation: SlackRunPresentationV3, error: unknown): void;
  /** A level only a test names. */
  webConversationLevel?: number | undefined;
  /**
   * Whether the person a web run answered still passes the chat rule in its
   * live conversation (authorizeWebRepair). A web run is repaired only when
   * this allows it; without it none is.
   */
  authorizeWebTurn?: ((root: SlackRunPresentationV3['root']) => Promise<'allowed' | 'denied' | 'unavailable'>) | undefined;
}

const SLACK_PRESENTATION_REPAIR_MIN_BACKOFF_MS = 30_000;
const SLACK_PRESENTATION_REPAIR_MAX_BACKOFF_MS = 15 * 60_000;
/** Repair attempts (about 30 minutes of backoff) before owed follow-ups are abandoned. */
const SLACK_CONTINUATION_REPAIR_ATTEMPTS = 6;

export interface SlackPresentationRepairDrainResult {
  attempted: number;
  retryableRemaining: number;
  nextRetryAt?: number;
}

type SlackPresentationRepairStage =
  | 'presentation_load'
  | 'terminal_intent_prepare'
  | 'terminal_intent_reload'
  | 'terminal_delivery_receipt'
  | 'terminal_delivery_reload'
  | 'continuation_delivery'
  | 'thread_generation_lookup'
  | 'latest_generation_unproven'
  | 'agent_session_settlement'
  | 'shared_effect_supersession'
  | 'activity_cleanup_intent'
  | 'activity_clear'
  | 'activity_cleanup_receipt'
  | 'lifecycle_settlement'
  | 'presentation_reload';

/** Content-free stage marker for durable repair telemetry and diagnosis. */
class SlackPresentationRepairError extends NamedError {
  constructor(
    readonly stage: SlackPresentationRepairStage,
    options?: ErrorOptions,
  ) {
    super(`Slack presentation repair failed during ${stage}.`, options);
  }
}

export function slackPresentationRepairFailureCode(error: unknown): string | undefined {
  return error instanceof SlackPresentationRepairError
    ? `slack_presentation_repair_${error.stage}`
    : undefined;
}

/**
 * The deferred Slack post is the Run's canonical terminal artifact. Record its
 * acknowledgement first, then reuse the normal repair path to settle the Agent
 * Session and remove any visible activity.
 */
export async function acknowledgeDeferredTerminalSlackDelivery(input: {
  runId: string;
  state: SlackPresentationStatePort;
  client: WebClient;
}): Promise<SlackRunPresentationV3 | undefined> {
  let presentation = await repairStage(
    'presentation_load',
    () => input.state.getRunPresentation(input.runId),
  );
  if (presentation?.schemaVersion !== 3) return undefined;
  const agentName = presentation.owner.kind === 'selected_agent'
    ? presentation.owner.persona.name
    : presentation.owner.kind === 'agent_app'
      ? presentation.owner.agentName
      : 'Chickpea';
  const agentView = new SlackAgentViewPresentation({
    client: input.client,
    state: input.state,
    runId: presentation.runId,
    runFencingToken: presentation.runFencingToken,
    footer: { agentName, agentId: 'agent_default' },
  });
  if (presentation.terminalDelivery.state === 'none') {
    await repairStage(
      'terminal_intent_prepare',
      () => agentView.prepareDeferredTerminalDelivery('answer'),
    );
    presentation = await repairStage(
      'terminal_intent_reload',
      () => input.state.getRunPresentation(input.runId),
    );
  }
  if (presentation?.schemaVersion !== 3 ||
      presentation.terminalDelivery.state !== 'intended') return undefined;
  await repairStage(
    'terminal_delivery_receipt',
    () => agentView.recordTerminalDeliveryReceipt('acknowledged'),
  );
  const acknowledged = await repairStage(
    'terminal_delivery_reload',
    () => input.state.getRunPresentation(input.runId),
  );
  if (acknowledged?.schemaVersion !== 3) return undefined;
  return repairTerminalSlackPresentation(acknowledged, input.state, input.client);
}

/** Close lifecycle honestly when the durable deferred post is terminally undeliverable. */
export async function abandonDeferredTerminalSlackDelivery(input: {
  runId: string;
  state: SlackPresentationStatePort;
  /** The client that edits a run's messages in `channelId`: the bot its turn's stored speaker names. */
  resolveClient(workspaceId: string, turnJobId: string, channelId: string): Promise<WebClient>;
}): Promise<SlackRunPresentationV3 | undefined> {
  const abandoned = await recordDeferredTerminalAbandonment(input.runId, input.state);
  if (!abandoned) return undefined;
  // A web conversation has no Slack lifecycle to close, so no client is resolved.
  if (webTurnAwaitsSupport(abandoned.root.channelId)) return abandoned;
  const client = await input.resolveClient(abandoned.root.workspaceId, abandoned.turnJobId, abandoned.root.channelId);
  return repairTerminalSlackPresentation(abandoned, input.state, client);
}

/**
 * Close a run's V3 lifecycle when its terminal can no longer be posted by the
 * relay that owns it. Abandonment is the only transition that moves an
 * unresolved terminal (pending, unknown, or failed receipt; starting/unknown stream)
 * into the auto-repairable set. Without it the Agent Session stays
 * "processing" and the visible activity status is never cleared, because
 * `listAutoRepairableV3` only selects acknowledged or abandoned terminals.
 * Never throws: the caller is already recording recovery, and durable repair
 * owns any Slack effect that fails here.
 */
export async function abandonTerminalSlackPresentationBestEffort(input: {
  runId: string;
  state: SlackPresentationStatePort | undefined;
  client: WebClient;
  requireUnresolvedDelivery?: boolean;
}): Promise<void> {
  if (!input.state) return;
  try {
    if (input.requireUnresolvedDelivery) {
      const current = await input.state.getRunPresentation(input.runId);
      if (current?.schemaVersion !== 3) return;
      const unresolvedTerminal = current.terminalDelivery.state === 'intended' &&
        current.terminalDelivery.operation.certainty !== 'acknowledged';
      if (!unresolvedTerminal && current.stream.state !== 'starting' &&
          current.stream.state !== 'unknown') return;
    }
    await abandonDeferredTerminalSlackDelivery({
      runId: input.runId,
      state: input.state,
      resolveClient: async () => input.client,
    });
  } catch {
    // Terminal delivery is already ambiguous or exhausted. Do not post a
    // second answer; durable presentation repair owns later idempotent cleanup.
    console.warn('[chickpea] Slack terminal presentation abandonment needs repair');
  }
}

/**
 * Last resort after a run's attempts and its recovery notice both failed:
 * the notice could not travel through a presentation stuck on an unresolved
 * terminal, so post it fresh in the Run's thread under its frozen owner.
 * The client_msg_id is fixed per Run, so a repeat returns the original post.
 * Never throws.
 */
export async function postRecoveryNoticeBestEffort(input: {
  client: WebClient;
  state: SlackPresentationStatePort | undefined;
  runId?: string;
  turnId: string;
  channelId: string;
  threadTs: string;
  text: string;
}): Promise<boolean> {
  let presentation: Awaited<ReturnType<SlackPresentationStatePort['getRunPresentation']>>;
  try {
    presentation = input.runId ? await input.state?.getRunPresentation(input.runId) : undefined;
  } catch {
    // The owner persona is cosmetic; the notice still posts.
    presentation = undefined;
  }
  const v3 = presentation?.schemaVersion === 3 ? presentation : undefined;
  try {
    await input.client.chat.postMessage({
      channel: v3?.root.channelId ?? input.channelId,
      thread_ts: v3?.root.threadTs ?? input.threadTs,
      text: input.text,
      client_msg_id: slackClientMessageId(`recovery_notice:${input.runId ?? input.turnId}`),
      ...(v3?.owner.kind === 'selected_agent'
        ? { username: v3.owner.persona.name, icon_url: v3.owner.persona.avatarUrl }
        : {}),
    } as unknown as Parameters<WebClient['chat']['postMessage']>[0]);
    return true;
  } catch {
    console.warn('[chickpea] Slack recovery notice could not be posted');
    return false;
  }
}

/**
 * Retry only idempotent post-terminal effects with confirmed non-delivery.
 * Pending or unknown receipts remain quarantined because Slack may already
 * have applied them.
 */
export async function drainSlackPresentationRepairs(
  options: SlackPresentationRepairDrainOptions,
): Promise<SlackPresentationRepairDrainResult> {
  const now = options.now?.() ?? Date.now();
  let attempted = 0;
  let retryableRemaining = 0;
  let nextRetryAt: number | undefined;
  for (const presentation of options.presentations) {
    if (!hasRetryableTerminalRepair(presentation)) continue;
    // Not counted as owed either: a build that can repair it lists it again.
    if (webTurnAwaitsSupport(presentation.root.channelId, options.webConversationLevel)) continue;
    if (presentation.repair?.nextRetryAt !== undefined &&
        presentation.repair.nextRetryAt > now) {
      retryableRemaining += 1;
      nextRetryAt = earlier(nextRetryAt, presentation.repair.nextRetryAt);
      continue;
    }
    const scheduledRetryAt = now + presentationRepairBackoffMs(
      (presentation.repair?.attempts ?? 0) + 1,
    );
    if (isWebConversationId(presentation.root.channelId)) {
      const access = await options.authorizeWebTurn?.(presentation.root).catch(() => 'unavailable' as const) ?? 'denied';
      // Refused, not closed: the attempt is recorded, so the rule is asked again only after the repair's backoff.
      if (access === 'denied') await recordRepairAttempt(presentation, options.state, scheduledRetryAt).catch(() => undefined);
      if (access !== 'allowed') continue;
    }
    attempted += 1;
    try {
      const scheduled = await recordRepairAttempt(
        presentation,
        options.state,
        scheduledRetryAt,
      );
      const client = await options.resolveClient(
        presentation.root.workspaceId, presentation.turnJobId, presentation.owner, presentation.root.channelId,
      );
      const repaired = await repairTerminalSlackPresentation(
        scheduled,
        options.state,
        client,
      );
      if (hasRetryableTerminalRepair(repaired)) {
        retryableRemaining += 1;
        nextRetryAt = earlier(nextRetryAt, scheduledRetryAt);
      }
    } catch (error) {
      retryableRemaining += 1;
      nextRetryAt = earlier(nextRetryAt, scheduledRetryAt);
      options.onFailure?.(presentation, error);
    }
  }
  return {
    attempted,
    retryableRemaining,
    ...(nextRetryAt === undefined ? {} : { nextRetryAt }),
  };
}

export async function repairTerminalSlackPresentation(
  presentation: SlackRunPresentationV3,
  state: SlackPresentationStatePort,
  client: WebClient,
): Promise<SlackRunPresentationV3> {
  if (!hasRetryableTerminalRepair(presentation)) return presentation;
  if (presentation.terminalDelivery.state === 'none') return presentation;
  const terminalResult = presentation.terminalDelivery.result === 'failure'
    ? 'failure'
    : 'answer';
  const agentName = presentation.owner.kind === 'selected_agent'
    ? presentation.owner.persona.name
    : presentation.owner.kind === 'agent_app'
      ? presentation.owner.agentName
      : 'Chickpea';
  const agentView = new SlackAgentViewPresentation({
    client,
    state,
    runId: presentation.runId,
    runFencingToken: presentation.runFencingToken,
    footer: { agentName, agentId: 'agent_default' },
  });
  const presenter = new WebClientPresenter(client, {
    channelId: presentation.root.channelId,
    threadTs: presentation.root.threadTs,
    agentName,
    visibleOwner: presentation.owner,
    agentId: 'agent_default',
    userId: presentation.root.requesterUserId,
    workspaceId: presentation.root.workspaceId,
  }, undefined, {
    agentViewPresentation: agentView,
    activityProjection: presentation.activityProjection,
    ...(presentation.currentActivity?.operation.certainty === 'unknown'
      ? { activityMayBeVisible: true }
      : {}),
  });

  if (presentation.continuations?.state === 'active') {
    // Finish or abandon a half-posted long reply before settling lifecycle.
    // Pending and unknown parts reconcile by readback; none posts twice.
    await repairStage('continuation_delivery', () => agentView.deliverContinuations({
      abandonUnresolved: (presentation.repair?.attempts ?? 0) >= SLACK_CONTINUATION_REPAIR_ATTEMPTS,
    }));
  }
  const latestGeneration = await repairStage(
    'thread_generation_lookup',
    () => state.getLatestThreadSessionGeneration(presentation.root),
  );
  if (latestGeneration === undefined || latestGeneration < presentation.sessionGeneration) {
    throw new SlackPresentationRepairError('latest_generation_unproven');
  }
  const ownsSharedEffects = latestGeneration === presentation.sessionGeneration;
  if (ownsSharedEffects) {
    await repairStage(
      'agent_session_settlement',
      () => agentView.settleAgentSession(terminalResult),
    );
  } else {
    await repairStage(
      'shared_effect_supersession',
      () => agentView.supersedeSharedRepairEffects(),
    );
  }
  const cleanup = await repairStage(
    'activity_cleanup_intent',
    () => agentView.prepareActivityCleanup(),
  );
  if (cleanup.kind === 'prepared' &&
      (ownsSharedEffects || cleanup.projection.surface === 'message')) {
    const certainty = await repairStage('activity_clear', () => presenter.clearStatus());
    await repairStage(
      'activity_cleanup_receipt',
      () => agentView.recordActivityCleanupReceipt(cleanup.operationId, certainty),
    );
  }
  await repairStage('lifecycle_settlement', () => agentView.settleLifecycle());

  const repaired = await repairStage(
    'presentation_reload',
    () => state.getRunPresentation(presentation.runId),
  );
  if (repaired?.schemaVersion !== 3) {
    throw new SlackPresentationRepairError('presentation_reload');
  }
  return repaired;
}

async function repairStage<T>(
  stage: SlackPresentationRepairStage,
  effect: () => Promise<T> | T,
): Promise<T> {
  try {
    return await effect();
  } catch (error) {
    if (error instanceof SlackPresentationRepairError) throw error;
    throw new SlackPresentationRepairError(stage, { cause: error });
  }
}

export function hasRetryableTerminalRepair(
  presentation: SlackRunPresentationV3,
): boolean {
  if (!presentation.repairRequired || !presentationHasTerminalOutcome(presentation)) return false;
  const session = presentation.agentSession.operation;
  const lifecycleRepairable = presentation.lifecyclePhase !== 'settled';
  const sessionRepairable = !presentation.agentSession.disposition &&
    (!session || session.certainty === 'failed');
  const ambiguousNativeActivity = presentation.activityProjection.surface ===
      'assistant_status' && presentation.activityProjection.state === 'unavailable' &&
    presentation.currentActivity?.operation.certainty === 'unknown';
  const cleanupRepairable = (presentation.activityProjection.state === 'visible' ||
      ambiguousNativeActivity) &&
    (presentation.cleanup.state === 'not_required'
      ? presentation.cleanup.disposition === undefined
      : presentation.cleanup.operation.certainty === 'failed');
  const continuationsOwed = presentation.continuations?.state === 'active';
  return lifecycleRepairable || sessionRepairable || cleanupRepairable || continuationsOwed;
}

function presentationRepairBackoffMs(attempt: number): number {
  const exponent = Math.max(0, Math.min(20, attempt - 1));
  return Math.min(
    SLACK_PRESENTATION_REPAIR_MAX_BACKOFF_MS,
    SLACK_PRESENTATION_REPAIR_MIN_BACKOFF_MS * (2 ** exponent),
  );
}

async function recordRepairAttempt(
  presentation: SlackRunPresentationV3,
  state: SlackPresentationStatePort,
  nextRetryAt: number,
): Promise<SlackRunPresentationV3> {
  const result = await state.transitionRunPresentation({
    runId: presentation.runId,
    workBindingGeneration: presentation.workBindingGeneration,
    runFencingToken: presentation.runFencingToken,
    expectedProjectionVersion: presentation.projectionVersion,
    expectedStreamState: presentation.stream.state,
    mutation: { kind: 'record_repair_attempt', nextRetryAt },
  });
  if (result.outcome !== 'applied' || result.presentation.schemaVersion !== 3) {
    throw new Error('Slack presentation repair attempt lost its V3 state.');
  }
  return result.presentation;
}

async function recordDeferredTerminalAbandonment(
  runId: string,
  state: SlackPresentationStatePort,
): Promise<SlackRunPresentationV3 | undefined> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const presentation = await state.getRunPresentation(runId);
    if (presentation?.schemaVersion !== 3) return undefined;
    if (presentation.terminalDelivery.state === 'abandoned' ||
        presentation.terminalDelivery.state === 'intended' &&
          presentation.terminalDelivery.operation.certainty === 'acknowledged') {
      return presentation;
    }
    const mutation = presentation.terminalDelivery.state === 'none'
      ? {
          kind: 'record_terminal_delivery_intent' as const,
          operationId: `terminal_${hash(`${presentation.runId}:answer:1`).slice(0, 24)}`,
          result: 'answer' as const,
        }
      : {
          kind: 'abandon_terminal_delivery' as const,
          operationId: presentation.terminalDelivery.operation.operationId,
        };
    const result = await state.transitionRunPresentation({
      runId: presentation.runId,
      workBindingGeneration: presentation.workBindingGeneration,
      runFencingToken: presentation.runFencingToken,
      expectedProjectionVersion: presentation.projectionVersion,
      expectedStreamState: presentation.stream.state,
      mutation,
    });
    if (result.outcome === 'applied' && result.presentation.schemaVersion === 3 &&
        result.presentation.terminalDelivery.state === 'abandoned') {
      return result.presentation;
    }
  }
  throw new Error('Slack deferred terminal abandonment lost its presentation fence.');
}

function hash(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function earlier(current: number | undefined, candidate: number): number {
  return current === undefined ? candidate : Math.min(current, candidate);
}
