import type { SettingsStore } from '../config/settings-store.ts';
import type { PlatformEnv } from '../config/state-backend.ts';
import type { ConfigStore } from '../config/store.ts';
import type { ResolvedAssignment } from '../config/types.ts';
import type { IdentityStore } from '../identity/types.ts';
import { resolveEffectiveConnectionAccounts } from '../connections/runtime.ts';
import {
  bindRoutineAgentAuthority,
  checkRoutineAgentAuthority,
  resolveRoutineAgentAuthority,
  selectScheduleConnectionAccounts,
  RoutineAuthorityError,
} from './agent-authority.ts';
import {
  createRoutineRunId,
  hashRoutineValue,
  routineDestinationBindingDigest,
  runNowOccurrenceKey,
} from './ids.ts';
import { ROUTINE_LIMITS } from './limits.ts';
import {
  normalizeOneTimeSchedule,
  normalizeRelativeOneTimeSchedule,
  normalizeRoutineSchedule,
  parseRoutineSchedule,
} from './schedule.ts';
import { normalizeAuthorityText } from './provenance.ts';
import {
  RoutineStateError,
  type RoutineDefinition,
  type RoutineOutputPolicy,
  type RoutineSaveSurface,
  type RoutineStore,
} from './types.ts';
import { validateRoutineDefinition } from './validation.ts';

// The schedule tool refuses a create, or an edit of the current version
// that changes the task, with this same sentence before the action is
// recorded, so the Agent sees one wording either way.
export const ROUTINE_CONNECTIONS_REQUIRED_MESSAGE =
  'Declare requiredConnectionAccountIds for new work or a changed task; use [] when no connection is needed.';

export type SlackScheduleCommand =
  | {
      kind: 'save';
      actionKey: string;
      itemId: string;
      actorUserId: string;
      actorMembershipId: string;
      workspaceId: string;
      channelId: string;
      agentId: string;
      channelThreadTs?: string;
      /** Where the person saved it; a retry of a Slack save is a Slack save. */
      saveSurface: RoutineSaveSurface;
      sourceRequest?: {
        requestText: string;
        eventId: string;
        messageTs: string;
        threadTs: string;
      };
      directDestination?: {
        conversationId: string;
        threadTs: string;
        ownerMembershipId: string;
      };
      routineId?: string;
      expectedVersion?: number;
      name: string;
      description: string;
      taskText: string;
      requiredConnectionAccountIds?: string[];
      schedule:
        | { kind: 'preserve' }
        | { kind: 'cron'; expression: string }
        | { kind: 'once'; localDateTime: string }
        | { kind: 'in'; minutes: number };
      timezone: string;
      outputPolicy: RoutineOutputPolicy;
    }
  | {
      kind: 'control';
      actorMembershipId: string;
      actionKey: string;
      itemId: string;
      actorUserId: string;
      actorClass?: 'operator' | 'member';
      routineId: string;
      expectedVersion: number;
      action: 'pause' | 'resume' | 'disable';
    }
  | {
      kind: 'run';
      actorMembershipId?: string;
      expectedVersion?: number;
      actionKey: string;
      itemId: string;
      actorUserId: string;
      routineId: string;
    };

type SlackScheduleCommandResult =
  | { effect: 'saved'; routine: RoutineDefinition; created: boolean }
  | { effect: 'controlled'; routine: RoutineDefinition }
  | { effect: 'run_queued'; routine: RoutineDefinition; runId: string };

export class SlackScheduleCommandError extends Error {
  readonly name = 'SlackScheduleCommandError';

  constructor(
    readonly code:
      | 'routines_unavailable_on_target'
      | 'schedule_authority_missing'
      | 'schedule_safety_pending'
      | 'schedule_command_failed',
    message: string,
    readonly safeRoutine?: Pick<RoutineDefinition, 'id' | 'version' | 'state'>,
  ) {
    super(message);
  }
}

interface SlackScheduleCommandDependencies {
  availabilityChecked?: boolean;
  routines: RoutineStore;
  config: ConfigStore;
  identity: IdentityStore;
  /** The installation's env and settings; a run now judges its model by their stored catalog. */
  env: PlatformEnv | undefined;
  settings?: SettingsStore;
  schedulingAvailable: boolean | (() => boolean | Promise<boolean>);
  now?: () => number;
  createRunId?: () => string;
  bindAuthority?: typeof bindRoutineAgentAuthority;
  resolveAuthority?: typeof resolveRoutineAgentAuthority;
}

/**
 * Apply one already-authorized schedule mutation. This is the single effect
 * boundary used by both workspace-management sagas and first-class Slack
 * schedule actions. Callers must authorize and derive destinations from
 * trusted host context before invoking it.
 */
export async function executeSlackScheduleCommand(
  command: SlackScheduleCommand,
  dependencies: SlackScheduleCommandDependencies,
): Promise<SlackScheduleCommandResult> {
  const now = dependencies.now ?? Date.now;
  const { RoutineService } = await import('./service.ts');
  const service = new RoutineService(dependencies.routines, {
    routineId: () => deterministicRoutineId(command.actionKey, command.itemId),
  });

  try {
    if (!dependencies.availabilityChecked && (command.kind !== 'control' || command.action === 'resume')) {
      const refusal = await (await import('./schedule-availability.ts')).scheduleRefusal(dependencies.config, command);
      if (refusal) throw new RoutineStateError('routine_action_unavailable', refusal);
    }
    if (command.kind === 'save' && command.routineId &&
        (!Number.isSafeInteger(command.expectedVersion) || command.expectedVersion! < 1)) {
      throw new RoutineStateError('routine_version_required',
        'A current expectedVersion is required to edit scheduled work. Inspect the schedule before editing.');
    }
    if (command.kind === 'control') {
      if (command.action === 'resume') await requireSchedulingAvailable(dependencies);
      const routine = await service.control({
        routineId: command.routineId,
        expectedVersion: command.expectedVersion,
        action: command.action,
        actorId: command.actorUserId,
        actorClass: command.actorClass ?? 'operator',
        reasonCode: 'workspace_management',
        idempotencyKey: effectKey(command, `control:${command.action}`),
      }, { kind: 'member', membershipId: command.actorMembershipId });
      return { effect: 'controlled', routine };
    }

    if (command.kind === 'run') {
      await requireSchedulingAvailable(dependencies);
      const routine = await dependencies.routines.getRoutine(command.routineId);
      if (!routine || routine.deletedAt !== null) {
        throw new RoutineStateError('routine_not_found', 'The routine was not found.');
      }
      if (routine.triggerKind === 'once') {
        throw new RoutineStateError(
          'routine_one_time_run_unsupported',
          'A one-time job runs only at its scheduled time. Create another one-time job for a different time.',
        );
      }
      const resolveAuthority = dependencies.resolveAuthority ?? ((candidate, env) =>
        resolveRoutineAgentAuthority(candidate, env, {
          config: dependencies.config,
          identity: dependencies.identity,
          ...(dependencies.settings ? { settings: dependencies.settings } : {}),
        }));
      const authority = await resolveAuthority(routine, dependencies.env);
      if (authority.engine && (!command.actorMembershipId || command.expectedVersion !== routine.version ||
          command.actorMembershipId !== authority.reference.runsAsMembershipId)) {
        const { SCHEDULE_AGENT_NOT_AVAILABLE } = await import('../config/store.ts');
        throw new RoutineStateError('routine_action_unavailable', SCHEDULE_AGENT_NOT_AVAILABLE);
      }
      const at = now();
      const run = await dependencies.routines.createOccurrence({
        runId: (dependencies.createRunId ?? createRoutineRunId)(),
        idempotencyKey: runNowOccurrenceKey(routine.id, command.actionKey),
        routineId: routine.id,
        routineVersion: routine.version,
        scheduledFor: at,
        triggerSource: 'run_now',
        requestedBy: command.actorUserId,
        ...(authority.engine ? { requesterMembershipId: command.actorMembershipId! } : {}),
        queuedAt: at,
        deadlineAt: at + ROUTINE_LIMITS.occurrenceDeadlineMs,
      });
      return { effect: 'run_queued', routine, runId: run.id };
    }

    await requireSchedulingAvailable(dependencies);
    const projection = command.schedule.kind === 'preserve'
      ? await preserveScheduleProjection(command, dependencies.routines, now())
      : scheduleTimingProjection(command.schedule, command.timezone, now());
    const existing = command.routineId
      ? await dependencies.routines.getRoutine(command.routineId)
      : undefined;
    const priorCreate = command.routineId
      ? undefined
      : await dependencies.routines.getRoutine(
          deterministicRoutineId(command.actionKey, command.itemId),
        );
    const created = !command.routineId && !priorCreate;
    if (command.requiredConnectionAccountIds === undefined && (!existing ||
        normalizeAuthorityText(command.taskText) !== normalizeAuthorityText(existing.taskText))) {
      throw new RoutineStateError('routine_connections_required', ROUTINE_CONNECTIONS_REQUIRED_MESSAGE);
    }
    if (command.requiredConnectionAccountIds === undefined && existing?.authorityBindingVersion !== undefined) {
      const reference = await dependencies.config.getAgentScheduleReference(existing.id);
      // The same save may be retrying its own pending binding, even after
      // controls advanced version. A different stale action still fails store CAS.
      const retryingSavedRevision = command.expectedVersion !== undefined &&
        existing.authorityBindingVersion === command.expectedVersion + 1;
      if (reference?.boundRoutineVersion !== existing.authorityBindingVersion && !retryingSavedRevision) {
        throw new RoutineStateError('routine_connections_required',
          'The saved schedule connections are not bound. Retry the original edit, or save the schedule again and explicitly choose its required connections, including none if appropriate.');
      }
    }
    if (command.requiredConnectionAccountIds !== undefined) {
      selectScheduleConnectionAccounts(command.requiredConnectionAccountIds, undefined,
        await resolveEffectiveConnectionAccounts({ config: dependencies.config,
          workspaceId: command.workspaceId, agentId: command.agentId,
          actorMembershipId: command.actorMembershipId }));
    }
    const direct = Boolean(command.directDestination) || existing?.destination.kind === 'direct_thread';
    const definition = scheduleDefinition(command, projection, direct);
    const request = command.routineId
      ? {
          action: 'edit' as const,
          routineId: command.routineId,
          ...(command.expectedVersion !== undefined
            ? { expectedVersion: command.expectedVersion }
            : {}),
          definition,
        }
      : { action: 'create' as const, definition };
    const destination = !existing && command.directDestination
      ? { kind: 'direct_thread' as const, ...command.directDestination }
      : command.channelThreadTs
        ? { kind: 'channel' as const, channelId: command.channelId, threadTs: command.channelThreadTs }
        : undefined;
    const agent = await dependencies.config.getAgent(command.agentId);
    const assignment: ResolvedAssignment = {
      workspaceId: command.workspaceId,
      channelId: command.channelId,
      agentId: agent.id,
      agent,
    };
    const intendedVersion = command.routineId ? command.expectedVersion! + 1 : 1;
    await checkRoutineAgentAuthority({
      routine: existing ?? priorCreate ?? {
        id: deterministicRoutineId(command.actionKey, command.itemId),
        workspaceId: command.workspaceId,
        channelId: command.channelId,
        destination: destination ?? { kind: 'channel', channelId: command.channelId },
      },
      assignment,
      actorMembershipId: command.actorMembershipId,
      env: dependencies.env,
      bindingVersion: intendedVersion,
    }, { config: dependencies.config, identity: dependencies.identity });
    const routine = await service.save({
      ...request,
      actorId: command.actorUserId,
      actorClass: 'operator',
      workspaceId: command.workspaceId,
      channelId: command.channelId,
      ...(destination ? { destination } : {}),
      nextRunAt: projection.nextRunAt,
      projectedDailyStarts: projection.projectedDailyStarts,
      reservations: projection.reservations,
      sourceVisibility: direct ? 'private' : 'unknown',
      saveSurface: command.saveSurface,
      ...(command.sourceRequest ? { provenance: {
        ...command.sourceRequest,
        sourceKind: 'slack_request' as const,
        ...(existing && normalizeAuthorityText(command.taskText) === normalizeAuthorityText(existing.taskText)
          ? {
              authoritySource: 'previous_revision' as const,
              sourceRoutineId: existing.id,
              sourceRoutineVersion: existing.version,
            }
          : { authoritySource: 'current_request' as const }),
      } } : {}),
    }, effectKey(command, 'save'), { kind: 'member', membershipId: command.actorMembershipId });

    if (routine.version > intendedVersion && routine.authorityBindingVersion !== intendedVersion) {
      return { effect: 'saved', routine, created: false };
    }
    try {
      const bindAuthority = dependencies.bindAuthority ?? ((input) =>
        bindRoutineAgentAuthority(input, {
          config: dependencies.config,
          identity: dependencies.identity,
        }));
      const reference = await bindAuthority({
        routine,
        assignment,
        actorMembershipId: command.actorMembershipId,
        ...(command.requiredConnectionAccountIds !== undefined
          ? { requiredConnectionAccountIds: command.requiredConnectionAccountIds }
          : {}),
        env: dependencies.env,
      });
      if (!existing && routine.destination.kind === 'direct_thread') {
        const digest = routineDestinationBindingDigest(
          routine.id,
          routine.workspaceId,
          routine.destination,
        );
        const activated = await dependencies.routines.activateDirectRoutine({
          routineId: routine.id,
          expectedVersion: routine.version,
          expectedReferenceRevision: reference.revision,
          destinationBindingDigest: digest,
        }, { kind: 'member', membershipId: command.actorMembershipId });
        return { effect: 'saved', routine: activated, created };
      }
    } catch {
      const pendingDirect = routine.destination.kind === 'direct_thread' &&
        routine.state === 'pending_authority';
      const safeRoutine = pendingDirect
        ? routine
        : await proveAuthorityFailureSafeState(
            dependencies.routines,
            routine.id,
            () => service.control({
              routineId: routine.id,
              expectedVersion: routine.version,
              action: 'pause',
              actorId: command.actorUserId,
              actorClass: 'operator',
              reasonCode: 'schedule_authority_missing',
              idempotencyKey: effectKey(command, 'authority-failed'),
            }, { kind: 'member', membershipId: command.actorMembershipId }),
          );
      throw new SlackScheduleCommandError(
        'schedule_authority_missing',
        pendingDirect
          ? 'The private schedule was saved inactive because its Agent authority could not be bound.'
          : 'The schedule was saved paused because its Agent authority could not be bound.',
        safeRoutine,
      );
    }
    return { effect: 'saved', routine, created };
  } catch (error) {
    if (error instanceof SlackScheduleCommandError || error instanceof RoutineStateError) throw error;
    if (error instanceof RoutineAuthorityError) {
      throw new RoutineStateError(
        error.reason === 'connection_unavailable' ? 'routine_connections_invalid' : 'routine_access_denied',
        error.message,
      );
    }
    console.warn('[chickpea:routines] schedule command failed', JSON.stringify({
      errorName: error instanceof Error ? error.name : 'unknown',
    }));
    throw new SlackScheduleCommandError(
      'schedule_command_failed',
      'The schedule command could not be applied.',
    );
  }
}

async function proveAuthorityFailureSafeState(
  routines: RoutineStore,
  routineId: string,
  compensate: () => Promise<RoutineDefinition>,
): Promise<RoutineDefinition> {
  try {
    const compensated = await compensate();
    if (isAuthorityFailureSafeState(compensated)) return compensated;
  } catch {
    try {
      const observed = await routines.getRoutine(routineId);
      if (observed && isAuthorityFailureSafeState(observed)) return observed;
    } catch {
      // The state owner must prove the safe state; a failed read cannot do so.
    }
    throw new SlackScheduleCommandError(
      'schedule_safety_pending',
      'The schedule is still recovering from an authority-binding failure.',
    );
  }
  throw new SlackScheduleCommandError(
    'schedule_safety_pending',
    'The schedule is still recovering from an authority-binding failure.',
  );
}

function isAuthorityFailureSafeState(
  routine: Pick<RoutineDefinition, 'state'>,
): boolean {
  return routine.state === 'paused' ||
    routine.state === 'disabled' ||
    routine.state === 'pending_authority';
}

type SaveCommand = Extract<SlackScheduleCommand, { kind: 'save' }>;

function scheduleDefinition(
  command: SaveCommand,
  projection: ReturnType<typeof scheduleTimingProjection> | Awaited<ReturnType<typeof preserveScheduleProjection>>,
  direct: boolean,
) {
  return {
    name: command.name,
    description: command.description,
    taskText: command.taskText,
    triggerKind: projection.schedule.kind === 'cron' ? 'schedule' as const : 'once' as const,
    scheduleInput: projection.schedule.kind === 'cron'
      ? projection.schedule.expression
      : projection.schedule.localDateTime,
    scheduleJson: projection.scheduleJson,
    timezone: command.timezone,
    outputPolicy: command.outputPolicy,
    authorityMode: direct ? 'live_direct_member_v1' as const : 'live_channel_v1' as const,
  };
}

/**
 * What a save that creates a schedule refuses from the request alone: its
 * timing, its text and its connections. A caller that acts before the save,
 * as a DM schedule's first message does, checks here first, so a request
 * the save would refuse has no effect.
 */
export async function checkScheduleCreation(
  command: SaveCommand,
  dependencies: Pick<SlackScheduleCommandDependencies, 'config' | 'now'>,
): Promise<void> {
  if (command.schedule.kind === 'preserve') {
    throw new RoutineStateError('routine_invalid_schedule', 'Preserving a schedule requires its ID and expected version.');
  }
  const projection = scheduleTimingProjection(command.schedule, command.timezone, (dependencies.now ?? Date.now)());
  validateRoutineDefinition(scheduleDefinition(command, projection, Boolean(command.directDestination)));
  if (command.requiredConnectionAccountIds === undefined) {
    throw new RoutineStateError('routine_connections_required', ROUTINE_CONNECTIONS_REQUIRED_MESSAGE);
  }
  const eligible = await resolveEffectiveConnectionAccounts({
    config: dependencies.config,
    workspaceId: command.workspaceId,
    agentId: command.agentId,
    actorMembershipId: command.actorMembershipId,
  });
  try {
    selectScheduleConnectionAccounts(command.requiredConnectionAccountIds, undefined, eligible);
  } catch (error) {
    if (!(error instanceof RoutineAuthorityError)) throw error;
    throw new RoutineStateError('routine_connections_invalid', error.message);
  }
}

/** A timing's next runs, or the RoutineStateError a save refuses it with. */
function scheduleTimingProjection(
  schedule: Exclude<Extract<SlackScheduleCommand, { kind: 'save' }>['schedule'], { kind: 'preserve' }>,
  timezone: string,
  at: number,
) {
  return schedule.kind === 'cron'
    ? normalizeRoutineSchedule(schedule.expression, timezone, at)
    : schedule.kind === 'once'
      ? normalizeOneTimeSchedule(schedule.localDateTime, timezone, at)
      : normalizeRelativeOneTimeSchedule(schedule.minutes, timezone, at);
}

/** The routine a save that creates one makes, the same on every retry of that action. */
export function deterministicRoutineId(actionKey: string, itemId: string): string {
  return `routine_${hashRoutineValue(`${actionKey}:${itemId}`).slice(0, 32)}`;
}

function effectKey(
  command: Pick<SlackScheduleCommand, 'actionKey' | 'itemId'>,
  effect: string,
): string {
  return `schedule-command:${command.actionKey}:${command.itemId}:${effect}`;
}

async function requireSchedulingAvailable(
  dependencies: SlackScheduleCommandDependencies,
): Promise<void> {
  const available = typeof dependencies.schedulingAvailable === 'function'
    ? await dependencies.schedulingAvailable()
    : dependencies.schedulingAvailable;
  if (!available) {
    throw new SlackScheduleCommandError(
      'routines_unavailable_on_target',
      'Routine scheduling is unavailable on this deployment.',
    );
  }
}

/** Read the exact reviewed revision; the caller supplies no canonical timestamp. */
async function preserveScheduleProjection(
  command: Extract<SlackScheduleCommand, { kind: 'save' }>,
  routines: RoutineStore,
  at: number,
) {
  if (!command.routineId || !Number.isSafeInteger(command.expectedVersion) || command.expectedVersion! < 1) {
    throw new RoutineStateError('routine_invalid_schedule', 'Preserving a schedule requires its ID and expected version.');
  }
  const revision = (await routines.listRevisions(command.routineId))
    .find((entry) => entry.version === command.expectedVersion);
  const definition = revision?.definition;
  if (!definition || definition.timezone !== command.timezone) {
    throw new RoutineStateError('routine_invalid_schedule', 'The saved schedule could not be preserved. Inspect it again before editing.');
  }
  const schedule = parseRoutineSchedule(definition.scheduleJson);
  if (schedule.kind === 'cron') {
    return normalizeRoutineSchedule(schedule.expression, definition.timezone, at);
  }
  if (schedule.at <= at) {
    throw new RoutineStateError('routine_one_time_elapsed',
      'This one-time job has elapsed. Choose a new future time to run it again.');
  }
  return {
    schedule,
    scheduleJson: definition.scheduleJson,
    nextRunAt: schedule.at,
    preview: [schedule.at],
    projectedDailyStarts: 0,
    reservations: [{ windowStart: schedule.at, count: 1 }],
  };
}
