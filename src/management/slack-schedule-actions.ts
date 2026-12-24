import { CHICKPEA_AGENT_ID } from '../config/agent-id.ts';
import { SCHEDULE_AGENT_NOT_AVAILABLE } from '../config/store.ts';
import { AGENT_AUTHORING_GUIDE_VERSION } from './agent-authoring/index.ts';
import { routineNextRunTime, routineUpcomingRunAt } from '../routines/message-format.ts';
import { scheduleActionId } from '../routines/ids.ts';
import { normalizeAuthorityText } from '../routines/provenance.ts';
import {
  ROUTINE_CONNECTIONS_REQUIRED_MESSAGE,
  SlackScheduleCommandError,
} from '../routines/slack-command.ts';
import {
  type RoutineDefinition,
  type RoutineScheduleAction,
  type RoutineScheduleActionResult,
  type RoutineStore,
} from '../routines/types.ts';
import {
  managementActorOriginKey,
  managementOperationDigest,
  managementStorageIdempotencyKey,
  validateManagementOperations,
} from './contracts.ts';
import { emitManagementMetric } from './telemetry.ts';
import { reconcileScheduleActionReceipts } from './receipts.ts';
import {
  slackManagementOrigin,
  startedWithoutPerson,
  type WorkspaceManagementService,
} from './service.ts';
import type { ManagementStore } from './store.ts';
import {
  ManagementError,
  type ManagementActorContext,
  type ManagementOperation,
  type ManagementRequestRecord,
} from './types.ts';
import type { SlackManagementSignal } from './slack-tools.ts';
import { isWebConversationId } from '../slack/web-conversation-id.ts';

// Exact Core sentences only. Never distinguish missing work from work the caller cannot see.
const SCHEDULE_GUIDANCE = new Set([
  SCHEDULE_AGENT_NOT_AVAILABLE, ROUTINE_CONNECTIONS_REQUIRED_MESSAGE,
  'The schedule Agent is not active in this Channel.', 'The schedule Agent is not available.',
  'A required account is unavailable. Select an eligible account explicitly; accounts are never substituted.',
  'A required connection is no longer available to the Runs as member.',
  'A one-time routine must be scheduled in the future.',
  'A one-time routine must use a local date and time like 2026-07-28T09:30.',
  'The one-time routine date and time is invalid.',
  'This one-time job has elapsed. Choose a new future time to run it again.',
  'A one-time job runs only at its scheduled time. Create another one-time job for a different time.',
  'Routine time zone must be a valid IANA time zone.',
  'That local time does not exist in the selected time zone. Choose another time.',
  'Routine schedules must be at least five minutes apart.', 'Routine schedule must be a five-field cron expression.',
  'Routine schedule has no occurrence in the next 370 days.', 'Too many routines run near that time.',
  'A routine destination is immutable.', 'A direct routine must remain private.', 'Routine destination is invalid.',
  'Wait for the active one-time occurrence to finish before editing it.', 'Routine already has an active occurrence.',
  'Routine content cannot contain credentials. Configure a channel connection instead.',
]);

function guidance(message?: string) {
  return message && SCHEDULE_GUIDANCE.has(message) ? { message } : {};
}

function scheduleRefusal(operation: SlackScheduleManagementOperation, error: ManagementError) {
  emitManagementMetric('operation.outcome', { surface: 'slack', operation: operation.kind,
    outcome: 'failed', reason: error.code, failureMessage: error.message });
  return { outcome: 'failed' as const, code: safeFailureCode(error.code), ...guidance(error.message) };
}

const ACTION_LEASE_MS = 30_000;
const ACTION_MAX_ATTEMPTS = 3;

export type SlackScheduleManagementOperation = Extract<ManagementOperation, {
  kind: 'save_routine' | 'control_routine' | 'run_routine';
}>;

// The tool may omit unchanged edit fields. Only a complete validated operation enters the ledger.
type ScheduleSave = Extract<ManagementOperation, { kind: 'save_routine' }>;
type ScheduleFields = 'name' | 'description' | 'taskText' | 'schedule' | 'timezone' | 'outputPolicy';
export type SlackScheduleToolOperation =
  | (Omit<ScheduleSave, ScheduleFields> & { [K in ScheduleFields]?: ScheduleSave[K] | undefined })
  | Exclude<SlackScheduleManagementOperation, { kind: 'save_routine' }>;

export type SlackScheduleActionOutcome =
  | RoutineScheduleActionResult
  | { outcome: 'pending'; actionId: string }
  | { outcome: 'confirmation_required'; proposalId: string; preview: string };

export interface SlackScheduleActionRpcRequest {
  signal: SlackManagementSignal;
  operation: SlackScheduleToolOperation;
}

interface SlackScheduleActionDependencies {
  management: ManagementStore;
  routines: RoutineStore;
  service: WorkspaceManagementService;
  now?: () => number;
  owner?: string;
}

/** Admit and attempt one first-class Slack scheduling action. */
export async function invokeSlackScheduleAction(input: {
  signal: SlackManagementSignal;
  context: ManagementActorContext;
  operation: SlackScheduleToolOperation;
  dependencies: SlackScheduleActionDependencies;
}): Promise<SlackScheduleActionOutcome> {
  const now = input.dependencies.now ?? Date.now;
  const operation = validateStandaloneScheduleOperation(input.signal, input.operation);
  const bound = await bindScheduleOperationToRequester(input.signal, input.context.membershipId, operation, input.dependencies.routines);
  const [validated] = validateManagementOperations([bound]) as [SlackScheduleManagementOperation];
  if (validated.kind !== 'control_routine' || validated.action === 'resume') {
    try {
      await input.dependencies.service.preflightScheduleAction(input.context, validated);
    } catch (error) {
      if (!(error instanceof ManagementError)) throw error;
      return scheduleRefusal(validated, error);
    }
  }
  const digest = managementOperationDigest([validated]);
  const actionId = scheduleActionId(input.signal.turnJobId, digest);
  const publicIdempotencyKey = `schedule-action:${actionId}`;
  if (startedWithoutPerson({ origin: slackManagementOrigin(input.signal) })) {
    return proposeScheduleAction(input, validated, publicIdempotencyKey);
  }
  const storageIdempotencyKey = managementStorageIdempotencyKey(
    input.context,
    publicIdempotencyKey,
  );
  const at = now();
  const request = await input.dependencies.management.reserveRequest({
    operationId: `management_${actionId}`,
    organizationId: input.context.organizationId,
    actorUserId: input.context.userId,
    actorMembershipId: input.context.membershipId,
    originKey: managementActorOriginKey(input.context),
    idempotencyKey: storageIdempotencyKey,
    digest,
    operations: [validated],
    at,
  });
  const action = await input.dependencies.routines.reserveScheduleAction({
    actionId,
    actionDigest: digest,
    requestOperationId: request.request.operationId,
    workspaceId: input.signal.workspaceId,
    actorUserId: input.context.userId,
    actorMembershipId: input.context.membershipId,
    agentId: input.signal.agentId,
    conversationKind: input.signal.conversationKind === 'im' ? 'im' : 'channel',
    channelId: input.signal.channelId,
    threadTs: input.signal.threadTs,
    messageTs: input.signal.messageTs,
    at,
  });
  if (action.status !== 'pending') {
    await reconcileReceipts(input.dependencies, now());
    return action.result!;
  }

  const owner = input.dependencies.owner ?? `foreground:${input.signal.turnJobId}`;
  const claim = await input.dependencies.routines.claimScheduleAction({
    actionId,
    owner,
    at: now(),
    leaseUntil: now() + ACTION_LEASE_MS,
  });
  if (claim.outcome === 'terminal') {
    await reconcileReceipts(input.dependencies, now());
    return claim.action.result!;
  }
  if (claim.outcome === 'pending') {
    await reconcileReceipts(input.dependencies, now());
    return { outcome: 'pending', actionId };
  }

  const settled = await applyClaimedScheduleAction({
    action: claim.action,
    operation: validated,
    context: input.context,
    publicIdempotencyKey,
    dependencies: input.dependencies,
    now,
  });
  await reconcileReceipts(input.dependencies, now());
  return settled.status === 'pending'
    ? { outcome: 'pending', actionId }
    : settled.result!;
}

/**
 * Another Agent's ask or a note from Chickpea started this turn, so no message of the person's asked
 * for this work: it becomes a proposal the person approves, and nothing
 * enters the schedule-action ledger.
 */
async function proposeScheduleAction(
  input: Parameters<typeof invokeSlackScheduleAction>[0],
  operation: SlackScheduleManagementOperation,
  idempotencyKey: string,
): Promise<SlackScheduleActionOutcome> {
  const proposal = await input.dependencies.service.proposeWorkspaceChanges({
    context: input.context,
    idempotencyKey,
    guideVersion: AGENT_AUTHORING_GUIDE_VERSION,
    authoringReason: 'agent_edit',
    operations: [operation],
  });
  return {
    outcome: 'confirmation_required',
    proposalId: proposal.proposalId,
    preview: proposal.presentation.slack,
  };
}

/** Interpret language in the model; bind scope and defaults here before durable admission. */
async function bindScheduleOperationToRequester(
  signal: SlackManagementSignal,
  actorMembershipId: string,
  operation: SlackScheduleToolOperation,
  routines: Pick<RoutineStore, 'getRoutine' | 'listRevisions'>,
): Promise<SlackScheduleManagementOperation> {
  if (signal.requesterText !== undefined && !signal.requesterText.trim()) {
    throw new ManagementError('invalid_request', 'Scheduled work requires the trusted current Slack request.');
  }
  let previous: RoutineDefinition | undefined;
  if (operation.kind !== 'save_routine' || operation.routineId) {
    if (typeof operation.routineId !== 'string' || !operation.routineId.trim()) {
      throw new ManagementError('invalid_request', 'The scheduled work was not found.');
    }
    previous = await routines.getRoutine(operation.routineId);
    // A web conversation holds no schedule: its turn reaches only the person's own DM schedules.
    const web = isWebConversationId(signal.channelId);
    if (!previous || previous.deletedAt !== null || previous.workspaceId !== signal.workspaceId ||
        (web
          ? previous.destination.kind !== 'direct_thread' || previous.destination.ownerMembershipId !== actorMembershipId
          : previous.channelId !== signal.channelId) ||
        (signal.conversationKind === 'im') !== (previous.destination.kind === 'direct_thread')) {
      throw new ManagementError('invalid_request', 'The scheduled work was not found.');
    }
  }
  if (operation.kind !== 'save_routine') return operation;
  // The save refuses a changed task without a connection choice, but only
  // after the action is recorded. An edit of the current version is checked
  // against this same routine, so refuse it before recording.
  if (previous && previous.version === operation.expectedVersion &&
      operation.requiredConnectionAccountIds === undefined && operation.taskText !== undefined &&
      normalizeAuthorityText(operation.taskText) !== normalizeAuthorityText(previous.taskText)) {
    throw new ManagementError('invalid_request', ROUTINE_CONNECTIONS_REQUIRED_MESSAGE);
  }
  if (previous && previous.version !== operation.expectedVersion &&
      ['name', 'description', 'taskText', 'schedule', 'timezone', 'outputPolicy'].some(
        (field) => operation[field as ScheduleFields] === undefined,
      )) {
    // Resolve omitted fields from the version the caller edited, not whatever
    // happens to be current on a replay after this or another action applied.
    const revision = (await routines.listRevisions(previous.id)).find(
      (entry) => entry.version === operation.expectedVersion,
    );
    if (!revision?.definition) throw new ManagementError('invalid_request', 'The scheduled work changed. Inspect it again before editing.');
    previous = { ...previous, ...revision.definition };
  }
  const schedule = operation.schedule ?? (previous
    ? operation.timezone === undefined || operation.timezone === previous.timezone
      ? { kind: 'preserve' as const }
      : previous.triggerKind === 'schedule'
        ? { kind: 'cron' as const, expression: previous.scheduleInput }
        : { kind: 'once' as const, localDateTime: previous.scheduleInput }
    : undefined);
  let profileTimezone: string | undefined;
  if (signal.requesterTimezone) {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: signal.requesterTimezone });
      profileTimezone = signal.requesterTimezone;
    } catch { /* An invalid Slack profile zone is unavailable, not a guessed default. */ }
  }
  // Relative delays are elapsed time and do not need a local wall-clock zone.
  const timezone = operation.timezone ?? previous?.timezone ?? profileTimezone ?? (schedule?.kind === 'in' ? 'UTC' : undefined);
  if (!timezone) {
    throw new ManagementError('invalid_request', "A timezone is required and none is available from the requester's Slack profile.");
  }
  const name = operation.name ?? previous?.name;
  const description = operation.description ?? previous?.description;
  const taskText = operation.taskText ?? previous?.taskText;
  if (name === undefined || description === undefined || taskText === undefined || schedule === undefined) {
    throw new ManagementError('invalid_request', 'Name, description, task text, and schedule are required.');
  }
  return { ...operation, name, description, taskText, schedule, timezone,
    outputPolicy: operation.outputPolicy ?? previous?.outputPolicy ?? 'post' };

}

/** Retry actions already admitted by a prior RPC or interrupted Agent turn. */
export async function retryDueSlackScheduleActions(input: {
  dependencies: SlackScheduleActionDependencies;
  resolveContext(
    action: RoutineScheduleAction,
    request: ManagementRequestRecord,
  ): Promise<ManagementActorContext>;
  limit?: number;
}): Promise<{ attempted: number; nextDueAt?: number }> {
  const now = input.dependencies.now ?? Date.now;
  const at = now();
  const owner = input.dependencies.owner ?? `alarm:${at}`;
  const claimed = await input.dependencies.routines.claimDueScheduleActions({
    owner,
    at,
    leaseUntil: at + ACTION_LEASE_MS,
    limit: input.limit ?? 10,
  });
  for (const action of claimed) {
    const request = await input.dependencies.management.getRequest(action.requestOperationId);
    const operation = request?.operations[0];
    if (!request || request.operations.length !== 1 ||
        (operation?.kind !== 'save_routine' && operation?.kind !== 'control_routine' &&
          operation?.kind !== 'run_routine')) {
      await input.dependencies.routines.settleScheduleAction({
        actionId: action.actionId,
        owner,
        expectedAttempt: action.attempts,
        result: { outcome: 'failed', code: 'schedule_action_payload_unavailable' },
        at: now(),
      });
      continue;
    }
    let context: ManagementActorContext;
    try {
      context = await input.resolveContext(action, request);
    } catch {
      await input.dependencies.routines.settleScheduleAction({
        actionId: action.actionId,
        owner,
        expectedAttempt: action.attempts,
        result: { outcome: 'failed', code: 'schedule_actor_unavailable' },
        at: now(),
      });
      continue;
    }
    await applyClaimedScheduleAction({
      action,
      operation,
      context,
      publicIdempotencyKey: `schedule-action:${action.actionId}`,
      dependencies: { ...input.dependencies, owner },
      now,
    });
  }
  await reconcileReceipts(input.dependencies, now());
  const nextDueAt = await input.dependencies.routines.nextScheduleActionDueAt();
  return { attempted: claimed.length, ...(nextDueAt !== undefined ? { nextDueAt } : {}) };
}

async function applyClaimedScheduleAction(input: {
  action: RoutineScheduleAction;
  operation: SlackScheduleManagementOperation;
  context: ManagementActorContext;
  publicIdempotencyKey: string;
  dependencies: SlackScheduleActionDependencies;
  now: () => number;
}): Promise<RoutineScheduleAction> {
  const owner = input.action.leaseOwner ?? input.dependencies.owner;
  if (!owner) throw new Error('Claimed schedule action owner is unavailable.');
  try {
    const result = await input.dependencies.service.applyWorkspaceChanges({
      context: input.context,
      idempotencyKey: input.publicIdempotencyKey,
      operations: [input.operation],
      acknowledgementOwner: 'caller',
      // Admitted only on the person's own message, which a retry no longer carries.
      approvalBasis: 'explicit_requester_command',
    });
    if (result.status === 'clarification_required') {
      throw new Error('A schedule operation returned Agent identity clarification.');
    }
    const outcome = result.outcomes[0];
    const routineRef = outcome?.changed?.find(({ kind }) => kind === 'routine');
    if (outcome?.disposition === 'applied' && routineRef) {
      const routine = await input.dependencies.routines.getRoutine(routineRef.id);
      return input.dependencies.routines.settleScheduleAction({
        actionId: input.action.actionId,
        owner,
        expectedAttempt: input.action.attempts,
        result: {
          outcome: 'applied',
          effect: input.operation.kind === 'save_routine'
            ? 'saved'
            : input.operation.kind === 'run_routine'
              ? 'run_queued'
              : 'controlled',
          routineId: routineRef.id,
          ...(routine ? {
            nextRunTime: routineNextRunTime(routineUpcomingRunAt(routine), routine.timezone),
            deliveryDestination: routine.destination.kind === 'direct_thread'
              ? 'direct_thread' as const
              : routine.destination.threadTs ? 'channel_thread' as const : 'channel' as const,
          } : {}),
          ...((routine?.version ?? routineRef.revision) !== undefined
            ? { routineVersion: routine?.version ?? routineRef.revision }
            : {}),
          ...(routine && ['active', 'paused', 'disabled', 'pending_authority'].includes(routine.state)
            ? { safeState: routine.state as 'active' | 'paused' | 'disabled' | 'pending_authority' }
            : {}),
        },
        at: input.now(),
      });
    }
    return input.dependencies.routines.settleScheduleAction({
      actionId: input.action.actionId,
      owner,
      expectedAttempt: input.action.attempts,
      result: {
        outcome: 'failed',
        code: safeFailureCode(outcome?.code ?? outcome?.disposition ?? 'schedule_failed'),
        ...guidance(outcome?.instruction),
        ...(routineRef ? {
          routineId: routineRef.id,
          ...await safeRoutineState(input.dependencies.routines, routineRef.id),
        } : {}),
      },
      at: input.now(),
    });
  } catch (error) {
    if (error instanceof ManagementError) {
      const routineRef = error.changed?.find(({ kind }) => kind === 'routine');
      return input.dependencies.routines.settleScheduleAction({
        actionId: input.action.actionId,
        owner,
        expectedAttempt: input.action.attempts,
        result: {
          ...scheduleRefusal(input.operation, error),
          ...(routineRef
            ? await failedRoutineResult(input.dependencies.routines, routineRef)
            : {}),
        },
        at: input.now(),
      });
    }
    const safetyTransitionPending = error instanceof SlackScheduleCommandError &&
      error.code === 'schedule_safety_pending';
    if (!safetyTransitionPending && input.action.attempts >= ACTION_MAX_ATTEMPTS) {
      const at = input.now();
      await input.dependencies.management.failRequest(input.action.requestOperationId, at);
      return input.dependencies.routines.settleScheduleAction({
        actionId: input.action.actionId,
        owner,
        expectedAttempt: input.action.attempts,
        result: { outcome: 'failed', code: 'schedule_internal_failure' },
        at,
      });
    }
    return input.dependencies.routines.deferScheduleAction({
      actionId: input.action.actionId,
      owner,
      expectedAttempt: input.action.attempts,
      nextAttemptAt: input.now() + retryDelay(input.action.attempts),
      at: input.now(),
    });
  }
}

async function reconcileReceipts(
  dependencies: SlackScheduleActionDependencies,
  at: number,
): Promise<void> {
  await reconcileScheduleActionReceipts({
    routines: dependencies.routines,
    management: dependencies.management,
    at,
  });
}

function validateStandaloneScheduleOperation(
  signal: SlackManagementSignal,
  operation: SlackScheduleToolOperation,
): SlackScheduleToolOperation {
  if (signal.conversationKind === 'mpim') {
    throw new ManagementError('invalid_request', 'Scheduling in group DMs is not supported.');
  }
  const direct = signal.conversationKind === 'im';
  if (operation.workspaceId !== signal.workspaceId) {
    throw new ManagementError('invalid_request', 'The schedule workspace must match this conversation.');
  }
  if (operation.kind === 'save_routine') {
    if (operation.agentId === CHICKPEA_AGENT_ID ||
        (signal.agentId !== CHICKPEA_AGENT_ID && operation.agentId !== signal.agentId)) {
      throw new ManagementError('forbidden', 'The addressed user Agent must own this schedule.');
    }
    if (direct && isWebConversationId(signal.channelId)) {
      const place = operation.routineId === undefined ? 'initiator_dm' : undefined;
      if (operation.channelId !== undefined || operation.destination?.kind !== place) {
        throw new ManagementError('invalid_request', 'A schedule made here must post in your Slack DM.');
      }
    } else if (direct) {
      if (operation.channelId !== undefined || operation.destination?.kind !== 'current_dm_thread') {
        throw new ManagementError('invalid_request', 'A DM schedule must use the current DM thread.');
      }
    } else if (operation.channelId !== signal.channelId ||
        (operation.destination !== undefined && operation.destination.kind !== 'current_channel_thread')) {
      throw new ManagementError('invalid_request', 'A Channel schedule must use the current Channel.');
    }
    return operation;
  }
  if ((direct && operation.channelId !== undefined) ||
      (!direct && operation.channelId !== signal.channelId)) {
    throw new ManagementError('invalid_request', 'The schedule destination must match this conversation.');
  }
  return operation;
}

async function safeRoutineState(
  routines: RoutineStore,
  routineId: string,
): Promise<{ safeState?: 'paused' | 'disabled' | 'pending_authority' }> {
  const routine = await routines.getRoutine(routineId);
  return routine && isFailedRoutineSafeState(routine.state)
    ? { safeState: routine.state }
    : {};
}

function isFailedRoutineSafeState(
  state: string,
): state is 'paused' | 'disabled' | 'pending_authority' {
  return state === 'paused' || state === 'disabled' || state === 'pending_authority';
}

async function failedRoutineResult(
  routines: RoutineStore,
  reference: { id: string },
): Promise<{ routineId: string; safeState?: 'paused' | 'disabled' | 'pending_authority' }> {
  return {
    routineId: reference.id,
    ...await safeRoutineState(routines, reference.id),
  };
}

function safeFailureCode(value: string): string {
  const normalized = value.toLowerCase().replace(/[^a-z0-9_]/g, '_').slice(0, 80);
  return normalized || 'schedule_failed';
}

function retryDelay(attempt: number): number {
  return Math.min(60_000, 2_000 * 2 ** Math.max(0, attempt - 1));
}
