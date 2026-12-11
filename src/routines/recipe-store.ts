/**
 * The routine store's side of starting a recipe's waiting schedules
 * (docs/design/agent-recipes.md, "A start is a fenced activation"). Loaded on
 * first use (cloudflare.ts routinesRecipe, RoutineStoreLogic).
 *
 * The routine store and the config store share one database, so each step
 * here is one transaction over the routine, its Agent reference and the
 * Agent's pending setup. Every step first checks that the Agent's record
 * still holds the start it was called for and still lists the schedule with
 * the routine it names, and writes nothing otherwise. A request that stalled
 * and wakes after its start was cancelled or replaced therefore creates,
 * binds, activates and deletes nothing.
 */
import { withoutPendingSchedules, type AgentPendingSetupSchedule } from '../config/agent-pending-setup.ts';
import { readActivation, writeActivationStep } from '../config/agent-recipe-store.ts';
import { hashRoutineValue, isOpaqueRoutineId } from './ids.ts';
import type {
  RecipeRoutineActivation,
  RecipeRoutineRelease,
  RecipeRoutineRpcRequest,
  RecipeRoutineRpcResponse,
  RecipeRoutineSave,
  RecipeRoutineStep,
  ReleaseRecipeRoutinesInput,
  SaveRecipeRoutineInactiveInput,
} from './recipe-types.ts';
import { normalizeRoutineSchedule, parseRoutineSchedule } from './schedule.ts';
import { definitionHash, type RoutineStoreLogic } from './store.ts';
import { RoutineStateError } from './types.ts';
import { validateRoutineDefinition } from './validation.ts';

type RecipeRoutineStore = Pick<
  RoutineStoreLogic,
  | 'db' | 'config' | 'now' | 'getRoutine' | 'assertCapacity' | 'insertRoutine' | 'insertPendingAuthority'
  | 'ensureRoutineWorkBinding' | 'insertRevision' | 'appendRoutineAudit' | 'replaceReservations'
  | 'deleteWaitingChannelRoutine'
>;

export function executeRecipeRoutineRequest(store: RecipeRoutineStore, request: RecipeRoutineRpcRequest): RecipeRoutineRpcResponse {
  switch (request.kind) {
    case 'save_inactive':
      return { kind: 'saved', result: saveRecipeRoutineInactive(store, request.input) };
    case 'activate':
      return { kind: 'activated', result: activateRecipeRoutine(store, request.input) };
    case 'release':
      return { kind: 'released', result: releaseRecipeRoutines(store, request.input) };
  }
}

function refuse(reason: string): never {
  throw new RoutineStateError(reason, 'The waiting schedule cannot start.');
}

/** A check that failed leaves the start standing: the transaction rolled back, and the caller releases the schedule. */
function orRefused<T>(step: () => T): T | { outcome: 'refused'; reason: string } {
  try {
    return step();
  } catch (error) {
    if (error instanceof RoutineStateError) return { outcome: 'refused', reason: error.code };
    throw error;
  }
}

function validStep(input: RecipeRoutineStep): boolean {
  return [input.agentId, input.activationId, input.scheduleKey, input.routineId].every(isOpaqueRoutineId);
}

/** The start's own schedule, while the Agent's record still holds this start and lists the schedule with this routine. */
function fenced(store: RecipeRoutineStore, input: RecipeRoutineStep) {
  const read = readActivation(store.config, input.agentId, input.activationId);
  const started = read?.setup.activation.schedules.find(({ key }) => key === input.scheduleKey);
  const waiting = read?.setup.schedules.find(({ key }) => key === input.scheduleKey);
  if (!read || !started || !waiting || started.scheduleId !== input.routineId) return undefined;
  return { ...read, activation: read.setup.activation, started, waiting };
}

/** What a waiting routine's pending row binds: this routine, in this start, to this Channel. Never a DM digest. */
function activationDigest(input: RecipeRoutineStep, workspaceId: string, channelId: string): string {
  return hashRoutineValue([
    'routine-recipe-activation-v1', input.routineId, input.agentId, input.activationId, input.scheduleKey, workspaceId, channelId,
  ].join('\0'));
}

/** The Agent is an active, enabled user Agent that answers in the start's Channel. */
function requireAgentInChannel(store: RecipeRoutineStore, agentId: string, workspaceId: string, channelId: string): void {
  const agent = store.config.getAgent(agentId);
  if (agent.kind !== 'user' || !agent.enabled || agent.lifecycle === 'archived') refuse('routine_recipe_agent_unavailable');
  if (store.config.getChannel(workspaceId, channelId)?.lifecycle === 'archived' ||
      !store.config.listAgentChannelGrants(workspaceId, channelId)
        .some((grant) => grant.agentId === agentId && grant.status === 'active')) {
    refuse('routine_recipe_channel_unavailable');
  }
}

/** Every account the start froze is still ready, bound to the Agent, and the frozen member's to use. */
function requireFrozenAccounts(
  store: RecipeRoutineStore,
  agentId: string,
  workspaceId: string,
  actorMembershipId: string,
  accountIds: readonly string[],
): void {
  if (accountIds.length === 0) return;
  const bound = new Set(store.config.listAgentConnectionBindings(agentId)
    .filter(({ enabled }) => enabled).map(({ connectionAccountId }) => connectionAccountId));
  const usable = new Set(store.config.listConnectionAccounts(workspaceId)
    .filter((account) => bound.has(account.id) && account.lifecycle === 'ready' &&
      (account.ownerKind !== 'member' || account.ownerMembershipId === actorMembershipId))
    .map(({ id }) => id));
  if (accountIds.some((id) => !usable.has(id))) refuse('routine_recipe_connection_unavailable');
}

function definitionOf(schedule: AgentPendingSetupSchedule, expression: string, scheduleJson: string) {
  return validateRoutineDefinition({
    name: schedule.name,
    description: '',
    taskText: schedule.task,
    triggerKind: 'schedule',
    scheduleInput: expression,
    scheduleJson,
    timezone: schedule.timezone,
    outputPolicy: schedule.post === 'always' ? 'post' : 'post_on_change',
    authorityMode: 'live_channel_v1',
  });
}

export function saveRecipeRoutineInactive(store: RecipeRoutineStore, input: SaveRecipeRoutineInactiveInput): RecipeRoutineSave {
  if (!validStep(input) || !isOpaqueRoutineId(input.workspaceId) || !isOpaqueRoutineId(input.actorUserId)) {
    throw new RoutineStateError('routine_recipe_invalid', 'The waiting schedule step is invalid.');
  }
  return orRefused(() => store.db.transaction((): RecipeRoutineSave => {
    const start = fenced(store, input);
    if (!start) return { outcome: 'fenced' };
    // One schedule in one start is one routine at most, however often this runs.
    const present = store.getRoutine(input.routineId);
    if (present) return { outcome: 'present', routine: present };
    const { channelId, actorMembershipId } = start.activation;
    requireAgentInChannel(store, input.agentId, input.workspaceId, channelId);
    requireFrozenAccounts(store, input.agentId, input.workspaceId, actorMembershipId, start.started.requiredConnectionAccountIds);
    const at = store.now();
    const projection = normalizeRoutineSchedule(start.waiting.cron, start.waiting.timezone, at);
    const definition = definitionOf(start.waiting, projection.schedule.expression, projection.scheduleJson);
    store.assertCapacity(input.workspaceId, channelId, 'schedule', projection.projectedDailyStarts, projection.reservations);
    store.insertRoutine({
      id: input.routineId,
      workspaceId: input.workspaceId,
      channelId,
      destination: { kind: 'channel', channelId },
      creatorUserId: input.actorUserId,
      definition,
      nextRunAt: projection.nextRunAt,
      projectedDailyStarts: projection.projectedDailyStarts,
      reservations: projection.reservations,
      actorId: input.actorUserId,
      at,
      sourceVisibility: 'unknown',
      waiting: true,
    });
    store.ensureRoutineWorkBinding(input.routineId, input.workspaceId, channelId, 'unknown', at);
    store.insertPendingAuthority(
      input.routineId, 1, activationDigest(input, input.workspaceId, channelId),
      projection.nextRunAt, projection.projectedDailyStarts, projection.reservations, at,
    );
    store.insertRevision(input.routineId, 1, definition, input.actorUserId, 'operator', null, at, 'admin');
    const routine = store.getRoutine(input.routineId)!;
    store.appendRoutineAudit(
      `routine:recipe-saved:${input.routineId}`, 'routine.created', routine,
      input.actorUserId, 'operator', null, definitionHash(definition), at,
    );
    // The reference binds in this transaction, with the accounts the start froze: none is resolved again.
    store.config.putAgentScheduleReference({
      scheduleId: input.routineId,
      agentId: input.agentId,
      workspaceId: input.workspaceId,
      channelId,
      destinationKind: 'channel',
      createdByMembershipId: actorMembershipId,
      runsAsMembershipId: actorMembershipId,
      authorityReceiptId: `schedule_authority_${hashRoutineValue(`${input.routineId}\0${actorMembershipId}`).slice(0, 32)}`,
      requiredConnectionAccountIds: start.started.requiredConnectionAccountIds,
      boundRoutineVersion: 1,
      state: 'active',
    }, 0);
    return { outcome: 'saved', routine };
  }));
}

export function activateRecipeRoutine(store: RecipeRoutineStore, input: RecipeRoutineStep): RecipeRoutineActivation {
  if (!validStep(input)) throw new RoutineStateError('routine_recipe_invalid', 'The waiting schedule step is invalid.');
  return orRefused(() => store.db.transaction((): RecipeRoutineActivation => {
    const start = fenced(store, input);
    if (!start) return { outcome: 'fenced' };
    const { channelId, actorMembershipId } = start.activation;
    const routine = store.getRoutine(input.routineId);
    if (!routine || routine.deletedAt !== null || routine.state !== 'pending_authority' ||
        routine.destination.kind !== 'channel' || routine.channelId !== channelId) {
      refuse('routine_authority_binding_invalid');
    }
    const reference = store.config.getAgentScheduleReference(routine.id);
    const frozen = start.started.requiredConnectionAccountIds;
    if (!reference || reference.agentId !== input.agentId || reference.workspaceId !== routine.workspaceId ||
        reference.channelId !== channelId || reference.destinationKind !== 'channel' ||
        reference.createdByMembershipId !== actorMembershipId || reference.runsAsMembershipId !== actorMembershipId ||
        reference.state !== 'active' || reference.boundRoutineVersion !== routine.version ||
        reference.requiredConnectionAccountIds.length !== frozen.length ||
        [...reference.requiredConnectionAccountIds].sort().some((id, index) => id !== frozen[index])) {
      refuse('routine_authority_binding_invalid');
    }
    const pending = store.db.get(
      'SELECT routine_version, destination_binding_digest FROM routine_pending_authority WHERE routine_id = ?',
      routine.id,
    );
    if (!pending || Number(pending.routine_version) !== routine.version ||
        pending.destination_binding_digest !== activationDigest(input, routine.workspaceId, channelId)) {
      refuse('routine_authority_binding_invalid');
    }
    requireAgentInChannel(store, input.agentId, routine.workspaceId, channelId);
    requireFrozenAccounts(store, input.agentId, routine.workspaceId, actorMembershipId, frozen);
    // The next run counts from now, not from when the routine was saved: a start may finish long after it began.
    const at = store.now();
    const schedule = parseRoutineSchedule(routine.scheduleJson);
    if (schedule.kind !== 'cron') refuse('routine_authority_binding_invalid');
    const projection = normalizeRoutineSchedule(schedule.expression, routine.timezone, at);
    store.assertCapacity(
      routine.workspaceId, channelId, 'schedule', projection.projectedDailyStarts, projection.reservations, routine.id,
    );
    store.db.run(
      `UPDATE routines SET state = 'active', next_run_at = ?, projected_daily_starts = ?,
         reservation_windows_json = ?, updated_at = ?
       WHERE id = ? AND version = ? AND state = 'pending_authority'`,
      projection.nextRunAt, projection.projectedDailyStarts, JSON.stringify(projection.reservations), at,
      routine.id, routine.version,
    );
    store.replaceReservations(routine.id, projection.reservations);
    store.db.run('DELETE FROM routine_pending_authority WHERE routine_id = ?', routine.id);
    const active = store.getRoutine(routine.id)!;
    store.appendRoutineAudit(
      `routine:recipe-activated:${routine.id}`, 'routine.activated', active,
      null, 'system', definitionHash(routine), definitionHash(active), at,
    );
    // The live schedule and its waiting entry never both exist, and are never both missing.
    const setup = writeActivationStep(
      store.config, input.agentId, start.revision, withoutPendingSchedules(start.setup, new Set([input.scheduleKey])),
    );
    return { outcome: 'activated', routine: active, setup };
  }));
}

export function releaseRecipeRoutines(store: RecipeRoutineStore, input: ReleaseRecipeRoutinesInput): RecipeRoutineRelease {
  if (!isOpaqueRoutineId(input.agentId) || !isOpaqueRoutineId(input.activationId) ||
      (input.scheduleKeys !== undefined && !input.scheduleKeys.every(isOpaqueRoutineId))) {
    throw new RoutineStateError('routine_recipe_invalid', 'The waiting schedule step is invalid.');
  }
  return store.db.transaction((): RecipeRoutineRelease => {
    const start = readActivation(store.config, input.agentId, input.activationId);
    if (!start) return { outcome: 'fenced' };
    const wanted = input.scheduleKeys ? new Set(input.scheduleKeys) : undefined;
    const released = start.setup.activation.schedules.filter(({ key }) => !wanted || wanted.has(key));
    const live = new Set<string>();
    for (const { key, scheduleId } of released) {
      // Only by the IDs this start holds: a routine a later start made is never touched.
      if (store.deleteWaitingChannelRoutine(scheduleId) || !store.getRoutine(scheduleId) ||
          store.getRoutine(scheduleId)!.deletedAt !== null) {
        store.db.run(
          'DELETE FROM config_agent_schedule_references WHERE schedule_id = ? AND agent_id = ?',
          scheduleId, input.agentId,
        );
      } else if (store.getRoutine(scheduleId)!.state === 'active') {
        // Cannot happen while activation removes the entry it activates; a live schedule never keeps a waiting entry.
        live.add(key);
      }
    }
    const keys = new Set(released.map(({ key }) => key));
    const stillWaiting = withoutPendingSchedules(start.setup, keys, { keepWaiting: true });
    const record = live.size > 0
      ? { ...stillWaiting, schedules: stillWaiting.schedules.filter(({ key }) => !live.has(key)) }
      : stillWaiting;
    return { outcome: 'released', setup: writeActivationStep(store.config, input.agentId, start.revision, record) };
  });
}
