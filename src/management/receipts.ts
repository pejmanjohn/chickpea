import { errorKind, knownErrorKind, slackCode } from '../observability/error-facts.ts';
import type { WebClient } from '@slack/web-api';

import type { PlatformEnv } from '../config/state-backend.ts';
import type { AgentSlackPresence } from '../config/types.ts';
import type { ConfigStore } from '../config/store.ts';
import { managedConnectorReadCopy } from '../connections/managed-copy.ts';
import type { IdentityStore } from '../identity/types.ts';
import {
  resolveSlackInstallationExecutionContext,
  type SlackInstallationExecutionResolver,
} from '../slack/installation-execution.ts';
import { ADD_LINK_ACTION, agentSlackAppsHost, hostPostSpeaker, ownBotClient } from '../slack/agent-apps/index.ts';
import type { AgentAppBot } from '../slack/agent-app-bots.ts';
import { renderSlackActionLink } from '../slack/message-format.ts';
import type { SlackPresentationStatePort } from '../slack/agent-view-presentation.ts';
import {
  abandonDeferredTerminalSlackDelivery,
  acknowledgeDeferredTerminalSlackDelivery,
  slackPresentationRepairFailureCode,
} from '../slack/presentation-repair.ts';
import { slackPlatformErrorCode } from '../slack/errors.ts';
import { isWebConversationId } from '../slack/web-conversation-id.ts';
import {
  handoffCreatedAgentThread,
  type CreatedAgentHandoffConfig,
} from '../slack/agent-routing.ts';
import type { ManagementStore } from './store.ts';
import { opaqueId } from '../work/admission.ts';
import { WorkStateError, type RunId, type WorkStore } from '../work/types.ts';
import { RoutineStateError, type RoutineScheduleAction, type RoutineStore } from '../routines/types.ts';
import type {
  ManagementReceiptDestination,
  ManagementReceiptOutboxRecord,
  ManagementReceipt,
  ManagementAgentAppAddRequest,
  ManagementAgentAppSwitchJob,
  ManagementAgentCreatedWelcome,
  ManagementChickpeaIntroduction,
  ChickpeaIntroductionAgent,
  ChickpeaIntroductionUsable,
  ManagementConnectorConnectedReceipt,
  ManagementRoutineSavedAcknowledgement,
  ManagementScheduleActionAcknowledgement,
  ManagementSetupReceipt,
  ManagementSetupCompletionAuthority,
  ManagementSetupRecord,
  ManagementSetupWake,
} from './types.ts';
import { emitManagementMetric } from './telemetry.ts';
import { managementResultFullyApplied } from './contracts.ts';

/** The most Agents Chickpea's introduction lists by name. */
export const CHICKPEA_INTRODUCTION_MAX_AGENTS = 5;

const OUTBOX_LEASE_MS = 30_000;
const OUTBOX_MAX_ATTEMPTS = 8;
const VIEW_AGENT_LINK_LABEL = 'View Agent';

/** Slack rejections a retry can never fix; settle them terminally at once. */
const PERMANENT_DELIVERY_CODES = new Set([
  'missing_scope',
  'not_allowed_token_type',
  'invalid_name',
  'channel_not_found',
  'message_not_found',
  'is_archived',
  'operation_not_allowed',
  'introduction_recipient_ineligible',
  'web_conversation_reference',
  'web_conversation',
]);
const PERSONA_FALLBACK_CODES = new Set([
  'missing_scope',
  'not_allowed_token_type',
  'invalid_name',
]);

type CompleteManagementSetupReceiptInput = ManagementSetupCompletionAuthority & {
  setup: ManagementSetupRecord;
  completedByUserId?: string;
  completedByMembershipId?: string;
  connectionAccountId?: string;
  connector?: string;
  accountLabel?: string;
  initiator: string;
  at: number;
  receiptKind?: 'connector_connected';
  agentId?: string;
  agentName?: string;
  toolkit?: string;
  ownerKind?: 'team' | 'member';
  accessLane?: 'read' | 'write';
  avatarUrl?: string;
  /** The Agent the setup wakes in its Slack thread instead of posting the receipt (setupWakeAgent). */
  wake?: ManagementSetupWake;
};

export async function completeManagementSetupReceipt(
  management: ManagementStore,
  input: CompleteManagementSetupReceiptInput,
): Promise<ManagementSetupRecord> {
  const receipt: ManagementSetupReceipt | ManagementConnectorConnectedReceipt =
    input.receiptKind === 'connector_connected'
      ? {
          kind: 'connector_connected',
          setupOperationId: input.setup.setupOperationId,
          connector: input.connector ?? input.setup.target.targetLabel,
          toolkit: input.toolkit ?? input.setup.target.provider,
          agentId: input.agentId ?? input.setup.target.agentId ?? 'unknown_agent',
          agentName: boundedLabel(
            input.agentName ?? input.setup.target.agentName ?? 'Agent',
          ),
          ownerKind: input.ownerKind ?? input.setup.target.ownerKind ?? 'member',
          accessLane: input.accessLane ?? input.setup.target.accessLane ?? 'read',
          ...(input.avatarUrl ? { avatarUrl: input.avatarUrl } : {}),
          completedAt: input.at,
        }
      : {
          setupOperationId: input.setup.setupOperationId,
          connector: input.connector ?? input.setup.target.targetLabel,
          target: input.setup.target.agentName ?? input.setup.target.targetLabel,
          scopes: [...input.setup.scopes],
          initiator: input.initiator,
          ...(input.accountLabel ? { accountLabel: boundedLabel(input.accountLabel) } : {}),
          completedAt: input.at,
        };
  const outbox: ManagementReceiptOutboxRecord = {
    outboxId: `receipt_${input.setup.setupOperationId}`,
    operationId: input.setup.setupOperationId,
    destination: receiptDestination(input.setup, input.wake),
    receipt,
    status: 'pending',
    attempts: 0,
    nextAttemptAt: input.at,
    createdAt: input.at,
    updatedAt: input.at,
  };
  return management.completeSetup({
    setupOperationId: input.setup.setupOperationId,
    ...(input.slackForm ? { slackForm: input.slackForm } : { browserSessionDigest: input.browserSessionDigest }),
    ...(input.completedByUserId ? { completedByUserId: input.completedByUserId } : {}),
    ...(input.completedByMembershipId
      ? { completedByMembershipId: input.completedByMembershipId }
      : {}),
    ...(input.connectionAccountId ? { connectionAccountId: input.connectionAccountId } : {}),
    receipt,
    outbox,
    at: input.at,
  });
}

export function formatManagementSetupReceipt(
  receipt: ManagementReceipt,
  options: {
    groupDm?: boolean;
    /** Chickpea's DM to the person who asked over MCP, not the Agent's reply in its thread. */
    initiatorDm?: boolean;
  } = {},
): string {
  if (isRoutineSavedAcknowledgement(receipt) || isScheduleActionReaction(receipt)) {
    throw new Error('A reaction acknowledgement cannot be formatted as a setup receipt.');
  }
  if (isAgentAppSwitchJob(receipt)) throw new Error('An Agent app switch job is not a message.');
  if (isScheduleActionAcknowledgement(receipt)) {
    if (receipt.transition === 'pending') {
      return '⏳ I’m still setting up that scheduled work. I’ll post the final outcome here.';
    }
    if (receipt.transition === 'failed') {
      return scheduleActionFailureText(receipt.code, receipt.safeState);
    }
    return `✅ That scheduled-work action completed.${scheduleActionSafeStateText(receipt.safeState)}`;
  }
  if (isAgentCreatedWelcome(receipt)) return formatAgentCreatedWelcome(receipt, options.groupDm === true);
  if (isAgentAppAddRequest(receipt)) return formatAgentAppAddRequest(receipt);
  if (isChickpeaIntroduction(receipt)) return formatChickpeaIntroduction(receipt);
  if (isConnectorConnectedReceipt(receipt)) {
    const scope = receipt.ownerKind === 'member' ? 'personal' : 'team';
    const access = receipt.accessLane === 'read' ? 'read-only' : 'read and write';
    if (options.initiatorDm) {
      return `✅ ${escapeSlackText(receipt.connector)} is now connected to ${escapeSlackText(receipt.agentName)}. Your ${scope}, ${access} connection is ready.`;
    }
    const copy = managedConnectorReadCopy(receipt.toolkit, receipt.connector);
    const action = receipt.accessLane === 'read'
      ? copy.receiptAction
      : `use the approved ${receipt.connector} capabilities`;
    return `✅ ${receipt.connector} is now connected. Your ${scope}, ${access} connection is ready — I can ${action} when you ask me here.`;
  }
  // The person reads one plain line; IDs and raw scopes stay in the record.
  const connector = escapeSlackText(receipt.connector);
  const account = receipt.accountLabel && receipt.accountLabel !== receipt.connector
    ? ` (${escapeSlackText(receipt.accountLabel)})`
    : '';
  const target = receipt.target !== receipt.connector ? ` to ${escapeSlackText(receipt.target)}` : '';
  return `✅ ${connector}${account} is now connected${target}.`;
}

interface ManagementReceiptDeliveryResult {
  deliveryRef: string;
  deliveryPersona?: 'agent' | 'chickpea';
}

interface AgentWelcomePresentationRuntime {
  state: SlackPresentationStatePort;
  /** The client that edits a turn's presentation in `channelId`: the bot its run speaks with. */
  resolveClient(workspaceId: string, turnJobId: string, channelId: string): Promise<WebClient>;
}

/** The Work calls that settle the Run of the turn an Agent welcome finishes. */
export type AgentWelcomeWorkPort = Pick<
  WorkStore,
  'getRun' | 'getBinding' | 'recordRunResponse' | 'startRunDelivery' |
  'finalizeRunDelivery' | 'settleRunWithoutDelivery'
>;

const UNSETTLED_RUN_STATUSES = new Set(['input_ready', 'executing', 'response_ready']);

/**
 * The welcome is the reply of the turn that created the Agent (or approved
 * its creation). That turn defers the reply to this outbox and ends without
 * settling its Run, so the Run is settled here: delivered when the welcome
 * posts, failed when the outbox gives up. Best effort and repeatable: the
 * Slack post is already final, so a Work failure is logged, never thrown.
 *
 * A Run this cannot settle is reported, not retried. The outbox calls this
 * once, after its irreversible post, and nothing drives a delivered receipt
 * again. A Run still before its input (its turn's Work writes queued behind a
 * slow store) could only be waited for here, holding every later receipt for
 * up to that backlog's deadline (SHADOW_BACKLOG_DEADLINE_MS) with no promise
 * it lands. It stays unsettled, and the warning names its status.
 */
async function settleAgentWelcomeRun(
  record: ManagementReceiptOutboxRecord,
  work: AgentWelcomeWorkPort | undefined,
  outcome:
    | { kind: 'delivered'; channelId: string; threadTs?: string; messageTs: string; text: string }
    | { kind: 'failed' },
): Promise<void> {
  if (!work || !isAgentCreatedWelcome(record.receipt)) return;
  const runId = record.receipt.presentationRunId as RunId | undefined;
  if (!runId) return;
  try {
    const run = await work.getRun(runId);
    if (run?.status === 'settled') return;
    if (!run || !UNSETTLED_RUN_STATUSES.has(run.status)) {
      warnAgentWelcomeRunUnsettled(record, `run_${run?.status ?? 'missing'}`);
      return;
    }
    const at = Date.now();
    if (outcome.kind === 'failed') {
      await work.settleRunWithoutDelivery({
        runId,
        fencingToken: run.fencingToken,
        terminalDisposition: 'failed',
        safeFailureCode: 'slack_delivery_exhausted',
        settledAt: at,
      });
      return;
    }
    const binding = await work.getBinding(run.bindingId);
    if (!binding || binding.sourceVisibility === 'unknown') {
      warnAgentWelcomeRunUnsettled(
        record,
        binding ? 'binding_visibility_unknown' : 'binding_missing',
      );
      return;
    }
    const method = 'slack_chat_post_message';
    const attemptId = opaqueId('delivery', `${runId}:${record.outboxId}`);
    await work.recordRunResponse({
      runId,
      fencingToken: run.fencingToken,
      sensitivity: binding.sourceVisibility,
      approvedOutput: outcome.text,
      renderedPayload: JSON.stringify({
        method,
        payload: {
          channel: outcome.channelId,
          ...(outcome.threadTs ? { thread_ts: outcome.threadTs } : {}),
          text: outcome.text,
        },
      }),
      recordedAt: at,
    });
    await work.startRunDelivery({
      runId,
      fencingToken: run.fencingToken,
      method,
      attemptId,
      startedAt: at,
    });
    await work.finalizeRunDelivery({
      runId,
      fencingToken: run.fencingToken,
      attemptId,
      outcome: 'delivered',
      deliveryRef: `slack:${outcome.channelId}:${outcome.messageTs}`,
      // An approval can queue its welcome before it settles its execution.
      // Without a disposition, finalizeRunDelivery falls back to
      // recoveredTerminalDisposition, which takes a delivery with no settled
      // execution for a recovered one (and warns as much).
      terminalDisposition: 'succeeded',
      finalizedAt: at,
    });
  } catch (error) {
    console.warn('[chickpea:management] Agent welcome Run settlement failed', JSON.stringify({
      outboxId: record.outboxId,
      // Every Work refusal is a WorkStateError; its code says which one.
      failureCode: loggedReceiptCode(error instanceof WorkStateError ? error.code : receiptDeliveryFailureCode(error)),
    }));
  }
}

function warnAgentWelcomeRunUnsettled(record: ManagementReceiptOutboxRecord, reason: string): void {
  console.warn('[chickpea:management] Agent welcome Run left unsettled', JSON.stringify({
    outboxId: record.outboxId,
    reason,
  }));
}

export async function completeAgentWelcomeDelivery(
  record: ManagementReceiptOutboxRecord,
  delivery: {
    workspaceId: string;
    channelId: string;
    threadTs?: string;
    messageTs: string;
    text: string;
    persona: 'agent' | 'chickpea';
    client: WebClient;
  },
  config: CreatedAgentHandoffConfig & {
    putSlackPublicContext(
      ...args: Parameters<ConfigStore['putSlackPublicContext']>
    ): Awaited<ReturnType<ConfigStore['putSlackPublicContext']>> |
      ReturnType<ConfigStore['putSlackPublicContext']>;
  },
  presentation?: AgentWelcomePresentationRuntime,
  work?: AgentWelcomeWorkPort,
): Promise<void> {
  if (!isAgentCreatedWelcome(record.receipt)) return;
  if (record.destination.kind === 'initiator_dm') {
    await completeDirectAgentWelcome(record.receipt, delivery, config);
    return;
  }
  if (record.destination.kind !== 'thread' || !delivery.threadTs) {
    throw new Error('The Agent welcome must target its creation thread.');
  }
  await settleAgentWelcomeRun(record, work, {
    kind: 'delivered',
    channelId: delivery.channelId,
    threadTs: delivery.threadTs,
    messageTs: delivery.messageTs,
    text: delivery.text,
  });
  emitManagementMetric('agent_creation.welcome_delivery', {
    surface: 'slack',
    outcome: 'delivered',
    deliveryPersona: delivery.persona,
    publicationStatus: record.receipt.publication?.status ?? 'partial',
  });
  let presentationError: unknown;
  if (record.receipt.presentationRunId && presentation) {
    try {
      await acknowledgeDeferredTerminalSlackDelivery({
        runId: record.receipt.presentationRunId,
        state: presentation.state,
        // Reuse the installation client that Slack just accepted for the
        // welcome. Resolving it again here creates a second failure boundary
        // after the irreversible post and can strand the terminal activity.
        client: delivery.client,
      });
    } catch (error) {
      // The Slack post is already durable. Still complete routing and public
      // context so one failed lifecycle effect cannot strand the Agent thread.
      presentationError = error;
    }
  }
  if (delivery.persona !== 'agent') {
    if (presentationError) throw presentationError;
    return;
  }
  await config.putSlackPublicContext({
    workspaceId: record.destination.workspaceId,
    channelId: record.destination.channelId,
    rootTs: record.destination.threadTs,
    messageTs: delivery.messageTs,
    role: 'agent',
    agentId: record.receipt.agentId,
    text: delivery.text,
  });
  if (presentationError) {
    console.warn('[chickpea:management] Agent welcome lifecycle settlement failed', JSON.stringify({
      outboxId: record.outboxId,
      failureCode: loggedReceiptCode(receiptDeliveryFailureCode(presentationError)),
    }));
    throw presentationError;
  }
}

/**
 * A welcome for a creation over MCP posts at the root of the creator's direct
 * message with Chickpea, and no Slack turn waits on it. When it posted as the
 * Agent, the Agent owns that message's thread, as it owns its creation thread
 * after a Slack welcome, so a reply there reaches it.
 */
async function completeDirectAgentWelcome(
  receipt: ManagementAgentCreatedWelcome,
  delivery: Parameters<typeof completeAgentWelcomeDelivery>[1],
  config: Parameters<typeof completeAgentWelcomeDelivery>[2],
): Promise<void> {
  emitManagementMetric('agent_creation.welcome_delivery', {
    surface: 'mcp',
    outcome: 'delivered',
    deliveryPersona: delivery.persona,
    publicationStatus: receipt.publication?.status ?? 'partial',
  });
  if (delivery.persona !== 'agent') return;
  await config.putSlackPublicContext({
    workspaceId: delivery.workspaceId,
    channelId: delivery.channelId,
    rootTs: delivery.messageTs,
    messageTs: delivery.messageTs,
    role: 'agent',
    agentId: receipt.agentId,
    text: delivery.text,
  });
  await handoffCreatedAgentThread({
    workspaceId: delivery.workspaceId,
    channelId: delivery.channelId,
    threadTs: delivery.messageTs,
    welcomeMessageTs: delivery.messageTs,
    agentId: receipt.agentId,
    requesterMembershipId: receipt.requesterMembershipId,
    surface: 'direct',
    config,
  });
}

export async function completeSettledAgentWelcomeHandoff(
  record: ManagementReceiptOutboxRecord,
  config: CreatedAgentHandoffConfig,
  management: Pick<ManagementStore, 'getChangeSetProposal'>,
): Promise<void> {
  if (!isAgentCreatedWelcome(record.receipt) || record.destination.kind !== 'thread' ||
      record.status !== 'delivered' || record.receipt.deliveryPersona !== 'agent' ||
      record.receipt.publication?.incomplete.includes('slack_presence')) return;
  if (record.receipt.deferredHandoffProposalId) {
    const proposal = await management.getChangeSetProposal(
      record.receipt.deferredHandoffProposalId,
    );
    // A stale or abandoned proposal keeps Chickpea ownership. The requester
    // can explicitly mention the new Agent to select it without weakening the
    // original proposal binding.
    if (proposal?.status !== 'completed' || !managementResultFullyApplied(proposal.result)) return;
  }
  const delivery = /^slack:([^:]+):(\d+\.\d+)$/.exec(record.deliveryRef ?? '');
  if (!delivery || delivery[1] !== record.destination.channelId) return;
  if (agentWelcomeInGroupDm(record.receipt, record.destination.channelId)) return;
  await handoffCreatedAgentThread({
    workspaceId: record.destination.workspaceId,
    channelId: record.destination.channelId,
    threadTs: record.destination.threadTs,
    welcomeMessageTs: delivery[2]!,
    agentId: record.receipt.agentId,
    requesterMembershipId: record.receipt.requesterMembershipId,
    surface: record.receipt.surface,
    config,
  });
}

export async function failAgentWelcomeDelivery(
  record: ManagementReceiptOutboxRecord,
  presentation?: AgentWelcomePresentationRuntime,
  work?: AgentWelcomeWorkPort,
): Promise<void> {
  await settleAgentWelcomeRun(record, work, { kind: 'failed' });
  if (!isAgentCreatedWelcome(record.receipt) || !record.receipt.presentationRunId ||
      !presentation || record.destination.kind !== 'thread') return;
  await abandonDeferredTerminalSlackDelivery({
    runId: record.receipt.presentationRunId,
    state: presentation.state,
    resolveClient: presentation.resolveClient,
  });
}

/**
 * An Agent welcome the outbox gave up on: settle its turn's Run as failed,
 * close its Slack lifecycle, and settle its held turn whatever that cleanup
 * does. The cleanup throws on the very rejections that end delivery (an
 * archived or missing channel, a missing scope); the turn must still
 * settle, or its executor keeps waiting on a receipt that will never be
 * posted.
 */
export async function failAgentWelcomeTurn(
  record: ManagementReceiptOutboxRecord,
  presentation: AgentWelcomePresentationRuntime | undefined,
  markTurnError: (turnJobId: string) => unknown,
  work?: AgentWelcomeWorkPort,
): Promise<void> {
  try {
    await failAgentWelcomeDelivery(record, presentation, work);
  } finally {
    if (isAgentCreatedWelcome(record.receipt) && record.receipt.turnJobId) {
      await markTurnError(record.receipt.turnJobId);
    }
  }
}

/** What a setup's wake needs from its receipt record: its thread, its Agent and person, and its fallback notice. */
export interface SetupWakeRequest {
  setupOperationId: string;
  workspaceId: string;
  channelId: string;
  threadTs: string;
  wake: ManagementSetupWake;
  notice: string;
  /** Set when the person's approval of the Agent's change, not a finished setup, starts the wake (SlackSetupWake). */
  startedBy?: 'approval';
  /**
   * 'dm_history' when the approval was a top-level DM message: the wake reads
   * the DM's recent messages, as that message's turn did, so it sees the
   * message that proposed the change in another root. Otherwise it reads its thread.
   */
  contextMode?: 'dm_history';
}

function setupWakeRequest(record: ManagementReceiptOutboxRecord): SetupWakeRequest | undefined {
  const { destination } = record;
  if (destination.kind !== 'thread' || !destination.wake) return undefined;
  return {
    setupOperationId: record.operationId,
    workspaceId: destination.workspaceId,
    channelId: destination.channelId,
    threadTs: destination.threadTs,
    wake: destination.wake,
    notice: formatManagementSetupReceipt(record.receipt),
  };
}

/**
 * A receipt that wakes its Agent posts nothing once the wake is queued: the
 * Agent's reply is the message. A wake that is refused or fails, or a drain
 * with no `wake`, posts the receipt as before, unless its thread is a web
 * conversation: Slack has no such place, so a failed wake is tried again and
 * a receipt with no queued wake fails for good.
 */
async function wakeInsteadOfReceipt(
  record: ManagementReceiptOutboxRecord,
  wake: ((request: SetupWakeRequest) => Promise<'queued' | 'refused'>) | undefined,
): Promise<ManagementReceiptDeliveryResult | undefined> {
  const request = setupWakeRequest(record);
  const web = 'channelId' in record.destination && isWebConversationId(record.destination.channelId);
  const refuseWeb = (): undefined => {
    if (web) throw Object.assign(new Error('A web conversation receives no Slack receipt.'), { name: 'web_conversation' });
  };
  if (!request || !wake) return refuseWeb();
  try {
    if (await wake(request) === 'queued') return { deliveryRef: `wake:${request.setupOperationId}` };
  } catch (error) {
    if (web) throw error;
    console.warn('[chickpea:management] setup wake failed; posting the receipt', JSON.stringify({
      outboxId: record.outboxId,
      error: errorKind(error),
    }));
  }
  return refuseWeb();
}

export async function drainManagementReceiptOutbox(input: {
  management: ManagementStore;
  deliver(record: ManagementReceiptOutboxRecord): Promise<ManagementReceiptDeliveryResult>;
  /** Queue a setup's wake (admitSetupWake); without it, every receipt posts. */
  wake?(request: SetupWakeRequest): Promise<'queued' | 'refused'>;
  onTerminalFailure?(record: ManagementReceiptOutboxRecord, failureCode: string): Promise<void>;
  onDeliveredSettled?(record: ManagementReceiptOutboxRecord): Promise<void>;
  now?: () => number;
  limit?: number;
}): Promise<{ delivered: number; retried: number; failed: number }> {
  const now = input.now ?? Date.now;
  const at = now();
  const claimed = await input.management.claimDueOutbox(
    at,
    input.limit ?? 10,
    at + OUTBOX_LEASE_MS,
  );
  let delivered = 0;
  let retried = 0;
  let failed = 0;
  const giveUp = async (record: ManagementReceiptOutboxRecord, failureCode: string): Promise<void> => {
    try {
      await input.onTerminalFailure?.(record, failureCode);
    } catch (cleanupError) {
      console.warn('[chickpea:management] terminal receipt cleanup failed', JSON.stringify({
        outboxId: record.outboxId,
        failureCode: loggedReceiptCode(receiptDeliveryFailureCode(cleanupError)),
      }));
    }
  };
  const warnFailed = (record: ManagementReceiptOutboxRecord, failureCode: string, terminal: boolean): void => {
    console.warn('[chickpea:management] receipt delivery failed', JSON.stringify({
      outboxId: record.outboxId,
      destination: record.destination.kind,
      attempt: record.attempts,
      terminal,
      failureCode: loggedReceiptCode(failureCode),
    }));
  };
  for (const record of claimed) {
    // The claim settled a receipt this release cannot read; nothing is sent for it.
    if (record.status === 'failed') {
      const failureCode = record.failureCode ?? 'unreadable_record';
      await giveUp(record, failureCode);
      warnFailed(record, failureCode, true);
      failed += 1;
      continue;
    }
    try {
      const result = await wakeInsteadOfReceipt(record, input.wake) ?? await input.deliver(record);
      const settled = await input.management.settleOutbox({
        outboxId: record.outboxId,
        outcome: 'delivered',
        at: now(),
        deliveryRef: result.deliveryRef,
        ...(result.deliveryPersona ? { deliveryPersona: result.deliveryPersona } : {}),
      });
      try {
        await input.onDeliveredSettled?.(settled);
      } catch (error) {
        console.warn('[chickpea:management] settled receipt bookkeeping failed', JSON.stringify({
          outboxId: record.outboxId,
          error: errorKind(error),
        }));
      }
      delivered += 1;
    } catch (error) {
      const failureCode = receiptDeliveryFailureCode(error);
      const terminal = isFinalOutboxAttempt(record) ||
        PERMANENT_DELIVERY_CODES.has(failureCode);
      await input.management.settleOutbox({
        outboxId: record.outboxId,
        outcome: terminal ? 'failed' : 'retry',
        at: now(),
        failureCode,
        ...(terminal ? {} : { nextAttemptAt: now() + receiptRetryDelay(record.attempts) }),
      });
      if (terminal) await giveUp(record, failureCode);
      warnFailed(record, failureCode, terminal);
      if (terminal) failed += 1;
      else retried += 1;
    }
  }
  if (claimed.length > 0) {
    emitManagementMetric('receipt.delivery', {
      outcome: failed > 0 ? 'failed' : retried > 0 ? 'retry' : 'delivered',
      operationCount: claimed.length,
    });
  }
  return { delivered, retried, failed };
}

export async function deliverManagementReceiptToSlack(
  record: ManagementReceiptOutboxRecord,
  input: {
    identity: Pick<IdentityStore, 'listExternalIdentities'> &
      Partial<Pick<IdentityStore, 'resolveSlackIdentity'>>;
    env?: PlatformEnv;
    resolveInstallation?: SlackInstallationExecutionResolver;
    /** An Agent's Slack presence, so a notice in its thread posts as the bot that speaks for it there. */
    agentPresence?: (agentId: string) => Promise<AgentSlackPresence | undefined>;
    /** A schedule action's Agent and the person who asked, so its receipts come from the bot that can post where it was asked. */
    scheduleAction?: (actionId: string) => Promise<Pick<RoutineScheduleAction, 'agentId' | 'actorUserId'> | undefined>;
    /** The workspace's Agent app bots, read before a schedule action so a workspace with none reads nothing more. */
    agentAppBots?: () => Promise<readonly AgentAppBot[]>;
    onDelivered?: (
      record: ManagementReceiptOutboxRecord,
      delivery: {
        workspaceId: string;
        channelId: string;
        threadTs?: string;
        messageTs: string;
        text: string;
        persona: 'agent' | 'chickpea';
        client: WebClient;
      },
    ) => void | Promise<void>;
  },
): Promise<ManagementReceiptDeliveryResult> {
  if (record.destination.kind === 'reaction') {
    if (!isRoutineSavedAcknowledgement(record.receipt) && !isScheduleActionReaction(record.receipt)) {
      throw new Error('The Slack reaction acknowledgement payload is invalid.');
    }
    const destination = record.destination;
    const execution = await (input.resolveInstallation
      ? input.resolveInstallation(destination.workspaceId, undefined, destination.channelId)
      : resolveSlackInstallationExecutionContext(destination.workspaceId, input.env, { conversation: destination.channelId }));
    if (execution.workspaceId !== destination.workspaceId) {
      throw new Error('Acknowledgement workspace does not match the Slack installation.');
    }
    const client = await scheduleReceiptBot(record, input, execution.workspaceId, destination.channelId) ?? execution.client;
    try {
      const response = await client.reactions.add({
        channel: destination.channelId,
        timestamp: destination.messageTs,
        name: record.receipt.emojiName,
      });
      if (response.ok === false) {
        if (response.error === 'already_reacted') {
          return { deliveryRef: reactionDeliveryRef(record) };
        }
        throw new Error('Slack did not acknowledge the schedule reaction.');
      }
    } catch (error) {
      if (slackPlatformErrorCode(error) !== 'already_reacted') throw error;
    }
    return { deliveryRef: reactionDeliveryRef(record) };
  }
  if (isRoutineSavedAcknowledgement(record.receipt)) {
    throw new Error('The Slack reaction acknowledgement destination is invalid.');
  }
  let channel: string;
  let threadTs: string | undefined;
  let workspaceId: string;
  if (record.destination.kind === 'thread') {
    workspaceId = record.destination.workspaceId;
    channel = record.destination.channelId;
    threadTs = record.destination.threadTs;
  } else if (record.destination.kind === 'initiator_dm') {
    const destination = record.destination;
    const binding = (await input.identity.listExternalIdentities()).find((candidate) =>
      candidate.organizationId === destination.organizationId &&
      candidate.userId === destination.userId);
    if (!binding) throw new Error('The initiating Slack member is unavailable.');
    workspaceId = binding.slackTeamId;
    channel = binding.slackUserId;
  } else {
    workspaceId = record.destination.workspaceId;
    channel = record.destination.slackUserId;
    const resolution = await input.identity.resolveSlackIdentity?.(workspaceId, channel);
    if (
      !resolution ||
      resolution.membership.status !== 'active' ||
      resolution.binding.slackTeamId !== workspaceId ||
      resolution.binding.slackUserId !== channel
    ) {
      const error = new Error('The Chickpea introduction recipient is no longer eligible.');
      error.name = 'introduction_recipient_ineligible';
      throw error;
    }
  }
  const execution = await (input.resolveInstallation
    ? input.resolveInstallation(workspaceId, undefined, channel)
    : resolveSlackInstallationExecutionContext(workspaceId, input.env, { conversation: channel }));
  if (execution.workspaceId !== workspaceId) {
    throw new Error('Receipt workspace does not match the Slack installation.');
  }
  if (record.destination.kind === 'slack_dm' || record.destination.kind === 'initiator_dm') {
    const opened = await execution.client.conversations.open({ users: channel });
    if (!opened.ok || !opened.channel?.id) throw new Error('Slack did not open the receipt DM.');
    channel = opened.channel.id;
  }
  const groupDm = record.destination.kind === 'thread' &&
    agentWelcomeInGroupDm(record.receipt, record.destination.channelId);
  const initiatorDm = record.destination.kind === 'initiator_dm';
  // A connector's Agent says it in its own thread; Chickpea says it in a DM.
  const agentReceipt = isConnectorConnectedReceipt(record.receipt) && !initiatorDm ? record.receipt : undefined;
  const text = formatManagementSetupReceipt(record.receipt, { groupDm, initiatorDm });
  // Where the Agent's own app would answer, its bot says it, with no persona; Chickpea's bot cannot post in that app's DM.
  // A web conversation's client is the one resolved above: no Agent app's bot is chosen to speak there.
  const web = isWebConversationId(channel);
  const ownBot = !web && agentReceipt && agentSlackAppsHost()
    ? await ownBotClient(input.env, workspaceId, agentReceipt.agentId, await hostPostSpeaker({
        env: input.env,
        agentId: agentReceipt.agentId,
        presence: await input.agentPresence?.(agentReceipt.agentId),
        channelId: channel,
        // A setup's thread names the person who finished it; a DM Chickpea opened above is its own.
        ...(record.destination.kind === 'thread' && record.destination.wake
          ? { userId: record.destination.wake.slackUserId }
          : {}),
      }))
    : undefined;
  const client = web
    ? execution.client
    : ownBot ?? await scheduleReceiptBot(record, input, workspaceId, channel) ?? execution.client;
  const baseMessage = {
    channel,
    ...(threadTs ? { thread_ts: threadTs } : {}),
    client_msg_id: record.outboxId,
    ...(agentReceipt
      ? {
          ...(ownBot ? {} : {
            username: agentReceipt.agentName,
            ...(agentReceipt.avatarUrl ? { icon_url: agentReceipt.avatarUrl } : {}),
          }),
          unfurl_links: false,
          unfurl_media: false,
        }
      : {}),
  };
  /** One post of the receipt's final words, with the Add to Slack button where the receipt asks for it. */
  const post = (words: string, via = client, extra: Record<string, unknown> = {}) => via.chat.postMessage({
    ...baseMessage, text: words, ...addToSlackBlocks(record.receipt, words), ...extra,
  } as Parameters<typeof execution.client.chat.postMessage>[0]);
  let response;
  let deliveredText = text;
  let persona: 'agent' | 'chickpea' = agentReceipt ? 'agent' : 'chickpea';
  if (isAgentCreatedWelcome(record.receipt)) {
    const slackPresenceIncomplete = record.receipt.publication?.incomplete.includes(
      'slack_presence',
    ) ?? false;
    if (slackPresenceIncomplete) {
      deliveredText = formatAgentWelcomeFallback(record.receipt, groupDm);
      response = await post(deliveredText, execution.client);
    } else {
      try {
        response = await post(text, execution.client, {
          username: record.receipt.persona.name,
          ...(record.receipt.persona.avatarUrl
            ? { icon_url: record.receipt.persona.avatarUrl }
            : {}),
        });
        persona = 'agent';
      } catch (error) {
        const code = slackPlatformErrorCode(error);
        if (!code || !PERSONA_FALLBACK_CODES.has(code)) throw error;
        deliveredText = formatAgentWelcomeFallback(record.receipt, groupDm);
        response = await post(deliveredText, execution.client);
      }
    }
  } else {
    response = await post(text);
  }
  if (!response.ok || !response.ts) throw new Error('Slack did not acknowledge the receipt.');
  try {
    await input.onDelivered?.(record, {
      workspaceId,
      channelId: channel,
      ...(threadTs ? { threadTs } : {}),
      messageTs: response.ts,
      text: deliveredText,
      persona,
      client,
    });
  } catch (error) {
    // Slack has already acknowledged the irreversible post. A follow-up route
    // or context write must never make the outbox retry and duplicate it.
    console.warn('[chickpea:management] post-delivery bookkeeping failed', JSON.stringify({
      outboxId: record.outboxId,
      error: errorKind(error),
    }));
  }
  return {
    deliveryRef: `slack:${channel}:${response.ts}`,
    ...(isAgentCreatedWelcome(record.receipt) ? { deliveryPersona: persona } : {}),
  };
}

/**
 * The client of an Agent's own app for a schedule action's receipt wherever
 * that app's bot speaks for the Agent: its own DM with the person who asked,
 * or a Channel or group DM its bot is in. So the Agent's reply and the receipt
 * beneath it have one sender. Undefined for any other receipt, for an Agent
 * with no live app, and without the port. A workspace with no Agent app reads
 * only its list of app bots. The app's bot posts with no persona; no schedule
 * receipt carries one.
 */
async function scheduleReceiptBot(
  record: ManagementReceiptOutboxRecord,
  input: Pick<Parameters<typeof deliverManagementReceiptToSlack>[1], 'env' | 'identity' | 'agentPresence' | 'agentAppBots' | 'scheduleAction'>,
  workspaceId: string,
  channelId: string,
): Promise<WebClient | undefined> {
  if (!isScheduleActionAcknowledgement(record.receipt) || !agentSlackAppsHost() || !input.scheduleAction) return undefined;
  if (!(await input.agentAppBots?.())?.length) return undefined;
  const action = await input.scheduleAction(record.operationId);
  const presence = action && await input.agentPresence?.(action.agentId);
  if (!action || presence?.kind !== 'agent_app') return undefined;
  // A DM is the app's own only when Slack names it as the app's DM with the person who asked.
  const userId = channelId.startsWith('D')
    ? (await input.identity.listExternalIdentities()).find((binding) =>
      binding.userId === action.actorUserId && binding.slackTeamId === workspaceId)?.slackUserId
    : undefined;
  return ownBotClient(input.env, workspaceId, action.agentId, await hostPostSpeaker({
    env: input.env,
    agentId: action.agentId,
    presence,
    channelId,
    ...(userId ? { userId } : {}),
  }));
}

function receiptDestination(
  setup: ManagementSetupRecord,
  wake: ManagementSetupWake | undefined,
): ManagementReceiptDestination {
  if (setup.origin.kind === 'slack') {
    return {
      kind: 'thread',
      workspaceId: setup.origin.workspaceId,
      channelId: setup.origin.channelId,
      threadTs: setup.origin.threadTs,
      ...(wake ? { wake } : {}),
    };
  }
  return {
    kind: 'initiator_dm',
    organizationId: setup.organizationId,
    userId: setup.actorUserId,
  };
}

function isRoutineSavedAcknowledgement(
  receipt: ManagementReceipt,
): receipt is ManagementRoutineSavedAcknowledgement {
  return 'kind' in receipt && receipt.kind === 'routine_saved_reaction';
}

function isScheduleActionAcknowledgement(
  receipt: ManagementReceipt,
): receipt is ManagementScheduleActionAcknowledgement {
  return 'kind' in receipt && receipt.kind === 'schedule_action';
}

/** Whether a failure of this claim settles the row for good: its last try. */
export function isFinalOutboxAttempt(record: Pick<ManagementReceiptOutboxRecord, 'attempts'>): boolean {
  return record.attempts >= OUTBOX_MAX_ATTEMPTS;
}

export function isAgentAppSwitchJob(receipt: ManagementReceipt): receipt is ManagementAgentAppSwitchJob {
  return 'kind' in receipt && receipt.kind === 'agent_app_switch';
}

export function isAgentCreatedWelcome(
  receipt: ManagementReceipt,
): receipt is ManagementAgentCreatedWelcome {
  return 'kind' in receipt && receipt.kind === 'agent_created_welcome';
}

const GROUP_DM_ANSWER_RULE = 'Only Agents everyone in this workspace can use answer in group DMs.';

/**
 * A new Agent starts in no Channel, and only Agents everyone in the workspace
 * can use answer in a group DM, so a welcome there leaves the thread with
 * Chickpea. Only a 1:1 DM's id starts with `D`; a group DM's looks like a
 * Channel's.
 */
export function agentWelcomeInGroupDm(receipt: ManagementReceipt, channelId: string): boolean {
  return isAgentCreatedWelcome(receipt) && receipt.surface === 'direct' && !channelId.startsWith('D');
}

function isChickpeaIntroduction(
  receipt: ManagementReceipt,
): receipt is ManagementChickpeaIntroduction {
  return 'kind' in receipt && receipt.kind === 'chickpea_introduction';
}

function formatAgentCreatedWelcome(receipt: ManagementAgentCreatedWelcome, groupDm: boolean): string {
  const incomplete = receipt.publication?.incomplete ?? [];
  if (incomplete.includes('slack_presence')) return formatAgentWelcomeFallback(receipt, groupDm);
  const lines = [welcomeGreeting(receipt, boundedSlackText, (name) => `*${name}*`)];
  const handleChange = takenHandleText(receipt, 'my');
  if (handleChange) lines.push(handleChange);
  if (receipt.notInSlackYet) lines.push(NOT_IN_SLACK_YET_LINES[receipt.notInSlackYet]);
  if (incomplete.includes('source_channel')) {
    lines.push(`I’m not in this Channel yet, so people here can’t mention me.${
      viewAgentLinkUrl(receipt) ? ' Open View Agent to add me.' : ''
    }`);
  }
  if (receipt.connectorNotices?.length) {
    lines.push(...receipt.connectorNotices.map(({ text }) => boundedSlackText(text, 500)));
  }
  if (receipt.connectorActions?.length) {
    lines.push(...receipt.connectorActions.map(({ label, setupUrl }) =>
      renderSlackActionLink(setupUrl, `Connect ${boundedSlackText(label, 80)}`)
    ));
  }
  if (receipt.followOnNotices?.length) {
    lines.push(...receipt.followOnNotices.map(({ text }) => text));
  }
  if (groupDm) {
    lines.push(`${GROUP_DM_ANSWER_RULE} Once I’m in a public Channel, mention me here. Until then, you can message me directly.`);
  }
  if (receipt.viewAgentUrl) {
    lines.push(renderSlackActionLink(receipt.viewAgentUrl, VIEW_AGENT_LINK_LABEL));
  } else if (receipt.suggestedConnector) {
    lines.push(
      `A sensible next step is to connect *${escapeSlackText(receipt.suggestedConnector)}* so I can work with live account data.`,
    );
    if (receipt.setupUrl) lines.push(renderSlackActionLink(receipt.setupUrl, VIEW_AGENT_LINK_LABEL));
  } else if (receipt.setupUrl) {
    lines.push('You can configure my connections and capabilities from my Agent page.');
    lines.push(renderSlackActionLink(receipt.setupUrl, VIEW_AGENT_LINK_LABEL));
  } else if (!groupDm && !receipt.firstAsk) {
    lines.push('Tell me what you’d like to work on first.');
  }
  if (receipt.firstAsk) lines.push(firstAskInvitation(receipt.firstAsk, 'me'));
  return lines.join('\n\n');
}

type BoundedText = (value: string, max: number) => string;

function welcomeGreeting(receipt: ManagementAgentCreatedWelcome, text: BoundedText, name: (value: string) => string): string {
  const description = receipt.agentDescription ? text(receipt.agentDescription, 400) : undefined;
  const handle = receipt.agentHandle ? ` (@${text(receipt.agentHandle, 80)})` : '';
  return `Hi — I’m ${name(text(receipt.agentName, 80))}${handle}.${description ? ` ${description}` : ''}`;
}

function firstAskInvitation(firstAsk: string, agent: 'me' | 'it', text: BoundedText = boundedSlackText): string {
  return `Try asking ${agent}: “${text(firstAsk, 200)}”`;
}

/**
 * An Agent's hello in its own name as plain text: the greeting and the first
 * thing to ask it, without links or notices. None for the hello Chickpea
 * posts in its place, which says something else.
 */
export function agentWelcomeQuote(receipt: ManagementReceipt): string | undefined {
  if (!isAgentCreatedWelcome(receipt) || receipt.publication?.incomplete.includes('slack_presence')) return undefined;
  const plain: BoundedText = (value, max) => value.slice(0, max).trim();
  return [
    welcomeGreeting(receipt, plain, (name) => name),
    ...(receipt.firstAsk ? [firstAskInvitation(receipt.firstAsk, 'me', plain)] : []),
  ].join('\n\n');
}

function formatAgentWelcomeFallback(receipt: ManagementAgentCreatedWelcome, groupDm: boolean): string {
  const name = boundedSlackText(receipt.agentName, 80);
  const handle = receipt.agentHandle ? `@${boundedSlackText(receipt.agentHandle, 80)}` : undefined;
  const incomplete = receipt.publication?.incomplete ?? [];
  const handleMissing = incomplete.includes('slack_presence');
  const channelMissing = incomplete.includes('source_channel');
  const viewAgentUrl = viewAgentLinkUrl(receipt);
  const openViewAgent = (purpose: string) => viewAgentUrl ? ` Open View Agent to ${purpose}.` : '';
  const created = `I created *${name}*`;
  const lead = receipt.notInSlackYet === 'owners_asked' || receipt.notInSlackYet === 'owner_needed'
    ? `${created}. A workspace Owner needs to add it to Slack before people can mention it.${
      receipt.notInSlackYet === 'owners_asked' ? ' I’ve asked them.' : ''
    }`
    : receipt.notInSlackYet === 'creator_adds'
    ? `${created}. It isn’t in Slack yet, so people can’t mention it. Choose Add to Slack to give it its own Slack app.`
    : handleMissing && channelMissing
    ? `${created}, but Slack wouldn’t create its handle${handle ? `, ${handle},` : ''} and I couldn’t add it to this Channel. People can’t mention it until that’s fixed.${openViewAgent('fix it')}`
    : handleMissing
    ? `${created}, but Slack wouldn’t create its handle${handle ? `, ${handle}` : ''}, so people can’t mention it yet.${openViewAgent('fix it')}`
    : channelMissing
    ? `${created}${handle ? ` (${handle})` : ''}, but I couldn’t add it to this Channel yet, so people here can’t mention it.${openViewAgent('add it')}`
    : `${created}${handle ? ` (${handle})` : ''}. Slack wouldn’t let me post its welcome as ${name}, so I’m posting it here.${
      groupDm
        ? ` ${GROUP_DM_ANSWER_RULE} Once it’s in a public Channel, mention it here.`
        : handle ? ` Mention ${handle} to talk to it.` : ''
    }`;
  const handleChange = handleMissing ? undefined : takenHandleText(receipt, 'its');
  const lines = [
    lead,
    ...(handleChange ? [handleChange] : []),
    ...(receipt.connectorNotices ?? []).map(({ text }) => boundedSlackText(text, 500)),
    ...(receipt.connectorActions ?? []).map(({ label, setupUrl }) =>
      renderSlackActionLink(setupUrl, `Connect ${boundedSlackText(label, 80)}`)
    ),
    ...(receipt.followOnNotices ?? []).map(({ text }) => text),
    ...(viewAgentUrl ? [renderSlackActionLink(viewAgentUrl, VIEW_AGENT_LINK_LABEL)] : []),
    ...(receipt.firstAsk ? [firstAskInvitation(receipt.firstAsk, 'it')] : []),
  ];
  return lines.join('\n\n');
}

/** What a new Agent not in Slack yet says about it, in its own voice, by who adds it. */
const NOT_IN_SLACK_YET_LINES = {
  creator_adds: 'I’m not in Slack yet, so people can’t mention me. Choose Add to Slack to give me my own Slack app.',
  owners_asked: 'I’m not in Slack yet. A workspace Owner needs to add me to Slack before people can mention me. I’ve asked them.',
  owner_needed: 'I’m not in Slack yet. A workspace Owner needs to add me to Slack before people can mention me.',
} satisfies Record<NonNullable<ManagementAgentCreatedWelcome['notInSlackYet']>, string>;

function isAgentAppAddRequest(receipt: ManagementReceipt): receipt is ManagementAgentAppAddRequest {
  return 'kind' in receipt && receipt.kind === 'agent_app_add_request';
}

function formatAgentAppAddRequest(receipt: ManagementAgentAppAddRequest): string {
  const name = `*${boundedSlackText(receipt.agentName, 80)}*`;
  const creator = receipt.creatorSlackUserId && /^[UW][A-Z0-9]+$/.test(receipt.creatorSlackUserId)
    ? `<@${receipt.creatorSlackUserId}> created ${name}`
    : `${name} was created`;
  return `${creator}, and it isn’t in Slack yet, so people can’t mention it. Choose Add to Slack to give it its own Slack app.`;
}

/**
 * The Add to Slack button, for a message that asks an Owner to add an Agent:
 * the text as sections, then a link to the host's hand-off page, which only
 * an Owner gets past.
 */
function addToSlackBlocks(receipt: ManagementReceipt, text: string): { blocks?: unknown[] } {
  const target = isAgentAppAddRequest(receipt) || (isAgentCreatedWelcome(receipt) && receipt.notInSlackYet === 'creator_adds')
    ? receipt
    : undefined;
  const host = agentSlackAppsHost();
  if (!target || !host) return {};
  return {
    blocks: [
      ...text.split('\n\n').map((paragraph) => ({ type: 'section', text: { type: 'mrkdwn', text: paragraph.slice(0, 3_000) } })),
      {
        type: 'actions',
        elements: [{
          type: 'button', style: 'primary', action_id: ADD_LINK_ACTION, url: host.addUrl(target.agentId),
          text: { type: 'plain_text', text: 'Add to Slack' },
        }],
      },
    ],
  };
}

function viewAgentLinkUrl(receipt: ManagementAgentCreatedWelcome): string | undefined {
  return receipt.viewAgentUrl ?? receipt.setupUrl;
}

function takenHandleText(
  receipt: ManagementAgentCreatedWelcome,
  owner: 'my' | 'its',
): string | undefined {
  if (!receipt.takenHandle || !receipt.agentHandle) return undefined;
  const changeHint = viewAgentLinkUrl(receipt)
    ? ' You can change it any time from View Agent.'
    : '';
  return `@${boundedSlackText(receipt.takenHandle, 80)} was already taken in this Slack workspace, so ${owner} handle is @${boundedSlackText(receipt.agentHandle, 80)}.${changeHint}`;
}

/**
 * Who Chickpea greets: the installer; a teammate with Agents they can use;
 * one Slack confirmed can use none; or one whose Agents are unknown.
 */
type ChickpeaIntroductionVariant =
  | { kind: 'installer' }
  | { kind: 'agents'; usable: ChickpeaIntroductionUsable }
  | { kind: 'no_agents' }
  | { kind: 'unknown' };

function chickpeaIntroductionVariant(receipt: ManagementChickpeaIntroduction): ChickpeaIntroductionVariant {
  if (receipt.trigger === 'first_owner') return { kind: 'installer' };
  if (!receipt.usable) return { kind: 'unknown' };
  return receipt.usable.agents.length > 0 ? { kind: 'agents', usable: receipt.usable } : { kind: 'no_agents' };
}

function formatChickpeaIntroduction(receipt: ManagementChickpeaIntroduction): string {
  const variant = chickpeaIntroductionVariant(receipt);
  switch (variant.kind) {
    case 'installer':
      return [
        'Hi, I’m *Chickpea*. I set up AI Agents for your team, right here in Slack.',
        'Each Agent has one job, like answering support questions or drafting weekly updates. Tell me what you need, and I’ll create the Agent, connect its tools, and add it to the right channels.',
        'What would you like your first Agent to help with?',
      ].join('\n\n');
    case 'agents': {
      const { agents, more } = variant.usable;
      const listed = agents.slice(0, CHICKPEA_INTRODUCTION_MAX_AGENTS);
      const unlisted = more + agents.length - listed.length;
      return [
        'Hi, I’m *Chickpea*. Your team uses me to set up AI Agents here in Slack. You can already use these:',
        [
          ...listed.map(introductionAgentLine),
          ...(unlisted > 0 ? [`Plus ${unlisted} more on my Home tab.`] : []),
        ].join('\n'),
        joinerClose(listed, unlisted),
      ].join('\n\n');
    }
    case 'no_agents':
      return [
        'Hi, I’m *Chickpea*. I set up AI Agents for your team, right here in Slack.',
        'Each Agent has one job, like answering support questions or drafting weekly updates. None are set up for you yet. Tell me about a task you do every week, and I’ll set up an Agent for it.',
      ].join('\n\n');
    case 'unknown':
      return [
        'Hi, I’m *Chickpea*. Your team uses me to set up AI Agents here in Slack.',
        'My Home tab lists the Agents you can use. To set up a new one, tell me what it should do.',
      ].join('\n\n');
  }
}

const JOINER_NEW_AGENT = 'To set up a new Agent for work you repeat, tell me what it should do.';

/** How to reach the listed Agents. One with its own Slack app is messaged directly, by its handle. */
function joinerClose(listed: readonly ChickpeaIntroductionAgent[], unlisted: number): string {
  const direct = listed.flatMap((agent) => {
    const handle = agent.ownApp && agent.handle ? introductionHandle(agent.handle) : '';
    return handle ? [`@${handle}`] : [];
  });
  if (direct.length === 0) {
    return `Mention an Agent in its Channel, or press Message next to it on my Home tab to talk to it privately. ${JOINER_NEW_AGENT}`;
  }
  const names = direct.length === 1 ? direct[0]! : `${direct.slice(0, -1).join(', ')} or ${direct.at(-1)!}`;
  if (direct.length === listed.length && unlisted === 0) {
    return `Mention an Agent in its Channel, or message ${names} directly to talk privately. ${JOINER_NEW_AGENT}`;
  }
  return `Mention an Agent in its Channel, or press Message next to it on my Home tab to talk to it privately. You can also message ${names} directly. ${JOINER_NEW_AGENT}`;
}

const SLACK_CHANNEL_ID = /^[CG][A-Z0-9]+$/;
/**
 * A handle whose underscores sit inside it. Slack reads those as text, and
 * without them the line names a different handle.
 */
const INERT_AGENT_HANDLE = /^[a-z0-9](?:[a-z0-9_-]{0,78}[a-z0-9])?$/;

function introductionHandle(handle: string): string {
  return INERT_AGENT_HANDLE.test(handle) ? handle : boundedSlackText(handle, 80);
}

/** One listed Agent. Its name, handle and purpose are user-entered, so they render inert. */
function introductionAgentLine(agent: ChickpeaIntroductionAgent): string {
  const handle = agent.handle ? introductionHandle(agent.handle) : '';
  const purpose = agent.purpose ? boundedSlackText(agent.purpose, 200) : '';
  const channel = agent.channelId && SLACK_CHANNEL_ID.test(agent.channelId) ? agent.channelId : undefined;
  const name = boundedSlackText(agent.name, 80);
  const label = [name ? `*${name}*` : '', handle ? `@${handle}` : ''].filter(Boolean).join(' ') || 'An Agent';
  return `• ${label}${channel ? ` in <#${channel}>` : ''}${purpose ? `: ${purpose}` : ''}`;
}

function escapeSlackText(value: string): string {
  return value
    .replace(/[\r\n\u0000-\u001f\u007f]+/g, ' ')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/[*_~`]/g, '');
}

function boundedSlackText(value: string, max: number): string {
  return escapeSlackText(value).slice(0, max).trim();
}

function isConnectorConnectedReceipt(
  receipt: ManagementReceipt,
): receipt is ManagementConnectorConnectedReceipt {
  return 'kind' in receipt && receipt.kind === 'connector_connected';
}

function isScheduleActionReaction(
  receipt: ManagementReceipt,
): receipt is ManagementScheduleActionAcknowledgement & {
  transition: 'applied'; emojiName: 'white_check_mark';
} {
  return isScheduleActionAcknowledgement(receipt) && receipt.transition === 'applied' &&
    receipt.emojiName === 'white_check_mark';
}

/**
 * Repair schedule acknowledgements from durable action state. Outbox insertion
 * happens before the queued marker; a crash between them safely replays the
 * deterministic INSERT OR IGNORE on the next alarm.
 */
export async function reconcileScheduleActionReceipts(input: {
  routines: Pick<
    RoutineStore,
    'listScheduleActionsNeedingReceipts' | 'markScheduleActionReceiptQueued'
  >;
  management: Pick<ManagementStore, 'putOutbox'>;
  at: number;
  limit?: number;
}): Promise<number> {
  const actions = await input.routines.listScheduleActionsNeedingReceipts(input.limit ?? 25);
  let reconciled = 0;
  for (const action of actions) {
    const phase = action.status === 'pending' ? 'pending' : 'terminal';
    const transition = action.status === 'pending'
      ? 'pending' as const
      : action.status === 'applied' ? 'applied' as const : 'failed' as const;
    const recoveredAfterPendingReceipt = action.pendingReceiptQueuedAt !== null;
    const immediateChannelSuccess = action.conversationKind === 'channel' &&
      transition === 'applied' && !recoveredAfterPendingReceipt;
    if (!immediateChannelSuccess) {
      const reaction = action.conversationKind === 'im' && transition === 'applied' &&
        !recoveredAfterPendingReceipt;
      const failedResult = transition === 'failed' && action.result?.outcome === 'failed'
        ? action.result
        : undefined;
      const appliedResult = transition === 'applied' && action.result?.outcome === 'applied'
        ? action.result
        : undefined;
      const nonActiveSafeState = appliedResult?.safeState && appliedResult.safeState !== 'active'
        ? appliedResult.safeState
        : undefined;
      const receipt: ManagementScheduleActionAcknowledgement = transition === 'pending'
        ? { kind: 'schedule_action', transition }
        : transition === 'applied'
          ? {
              kind: 'schedule_action',
              transition,
              ...(reaction ? { emojiName: 'white_check_mark' as const } : {}),
              ...(nonActiveSafeState ? { safeState: nonActiveSafeState } : {}),
            }
          : {
              kind: 'schedule_action',
              transition,
              code: failedResult?.code ?? 'schedule_failed',
              ...(failedResult?.safeState ? { safeState: failedResult.safeState } : {}),
            };
      await input.management.putOutbox({
        outboxId: `receipt_schedule_action_${action.actionId}_${phase}`,
        operationId: action.actionId,
        destination: reaction
          ? {
              kind: 'reaction',
              workspaceId: action.workspaceId,
              channelId: action.channelId,
              messageTs: action.messageTs,
            }
          : {
              kind: 'thread',
              workspaceId: action.workspaceId,
              channelId: action.channelId,
              threadTs: action.threadTs,
            },
        receipt,
        status: 'pending',
        attempts: 0,
        nextAttemptAt: input.at,
        createdAt: input.at,
        updatedAt: input.at,
      });
    }
    try {
      await input.routines.markScheduleActionReceiptQueued({
        actionId: action.actionId,
        phase,
        at: input.at,
      });
    } catch (error) {
      if (!(error instanceof RoutineStateError &&
          error.code === 'routine_schedule_action_conflict')) throw error;
      continue;
    }
    reconciled += 1;
  }
  return reconciled;
}

function scheduleActionFailureText(
  code: string | undefined,
  safeState: 'paused' | 'disabled' | 'pending_authority' | undefined,
): string {
  let failure: string;
  if (code === 'routines_unavailable_on_target') {
    failure = 'I couldn’t complete that scheduled-work action because scheduling is unavailable on this deployment.';
  } else if (code === 'schedule_authority_missing') {
    failure = 'I couldn’t complete that scheduled-work action because its Agent authority is unavailable.';
  } else {
    failure = 'I couldn’t complete that scheduled-work action.';
  }
  return `${failure}${scheduleActionSafeStateText(safeState)}`;
}

function scheduleActionSafeStateText(
  safeState: 'active' | 'paused' | 'disabled' | 'pending_authority' | undefined,
): string {
  if (safeState === 'paused') {
    return ' The affected schedule is paused, so it will not run.';
  }
  if (safeState === 'disabled') {
    return ' The affected schedule is disabled, so it will not run.';
  }
  if (safeState === 'pending_authority') {
    return ' The affected schedule is pending authority, so it will not run until authority is restored.';
  }
  return '';
}

function reactionDeliveryRef(record: ManagementReceiptOutboxRecord): string {
  const destination = record.destination;
  if (destination.kind !== 'reaction') throw new Error('Reaction destination is unavailable.');
  return `slack:${destination.channelId}:${destination.messageTs}:reaction`;
}

/** Content-free failure classification: a Slack error code or an error name. */
function loggedReceiptCode(code: string): string {
  return knownErrorKind(code) ? code : slackCode(code);
}

function receiptDeliveryFailureCode(error: unknown): string {
  const repairCode = slackPresentationRepairFailureCode(error);
  if (repairCode) return repairCode;
  const code = slackPlatformErrorCode(error);
  if (code) return code;
  if (error instanceof Error && error.name !== 'Error') return error.name;
  return 'slack_delivery_failed';
}

function receiptRetryDelay(attempts: number): number {
  return Math.min(15 * 60_000, 5_000 * 2 ** Math.max(0, attempts - 1));
}

function boundedLabel(value: string): string {
  const normalized = value.trim().replace(/[\r\n\u0000-\u001f\u007f]/g, ' ');
  return normalized.slice(0, 240) || 'Connected account';
}
