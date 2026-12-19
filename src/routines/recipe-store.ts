/**
 * The routine store's side of starting a recipe's waiting schedules
 * (docs/design/agent-recipes.md, "A start is a fenced activation"). Loaded on
 * first use (cloudflare.ts routinesRecipe, RoutineStoreLogic).
 *
 * The routine store and the config store share one database, so each step
 * here is one transaction over the routine, its Agent reference and the
 * Agent's pending setup. Every step first checks that the Agent's record
 * still holds the start it was called for and still lists the schedule, and
 * derives the routine's ID from the Agent, the start and the schedule. It
 * writes nothing otherwise. A request that stalled and wakes after its start
 * was cancelled or replaced therefore creates, activates and deletes nothing,
 * and a request that names another routine reaches none.
 *
 * The routine a start stages holds no name, task or schedule, no revision,
 * no work binding and no Agent reference. The task stays in the Agent's
 * record, which only its creator reads, until the activation writes all of
 * them in one transaction. A staged routine therefore has nothing to read
 * and nothing to run as, on this store's code or on any older code that
 * serves the same rows.
 */
import { withoutPendingSchedules, type AgentPendingSetupSchedule } from '../config/agent-pending-setup.ts';
import { UnboundScheduleError } from '../config/store.ts';
import { readActivation, writeActivationStep } from '../config/agent-recipe-store.ts';
import { hashRoutineValue, isOpaqueRoutineId, recipeRoutineActivationDigest, recipeRoutineId } from './ids.ts';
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
import { normalizeRoutineSchedule } from './schedule.ts';
import { definitionHash, type RoutineStoreLogic } from './store.ts';
import { RoutineStateError, type RoutineDefinitionContent } from './types.ts';
import { validateRoutineDefinition } from './validation.ts';

type RecipeRoutineStore = Pick<
  RoutineStoreLogic,
  | 'db' | 'config' | 'now' | 'getRoutine' | 'assertCapacity' | 'insertRoutine' | 'insertPendingAuthority'
  | 'ensureRoutineWorkBinding' | 'insertRevision' | 'appendRoutineAudit' | 'replaceReservations'
  | 'deleteStagedRecipeRoutine'
>;

/** A start lists at most this many schedules (agent-pending-setup.ts). */
const MAX_SCHEDULE_KEYS = 32;

function invalid(): RoutineStateError {
  return new RoutineStateError('routine_recipe_invalid', 'The waiting schedule step is invalid.');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The request is read as untrusted: its envelope, its IDs and its list are checked before any step runs. */
export function executeRecipeRoutineRequest(store: RecipeRoutineStore, request: RecipeRoutineRpcRequest): RecipeRoutineRpcResponse {
  const envelope: unknown = request;
  if (!isRecord(envelope) || !isRecord(envelope.input)) throw invalid();
  switch (request.kind) {
    case 'save_inactive':
      return { kind: 'saved', result: saveRecipeRoutineInactive(store, request.input) };
    case 'activate':
      return { kind: 'activated', result: activateRecipeRoutine(store, request.input) };
    case 'release':
      return { kind: 'released', result: releaseRecipeRoutines(store, request.input) };
    default:
      throw invalid();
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
    if (error instanceof UnboundScheduleError) return { outcome: 'refused', reason: 'scheduling_unavailable' };
    if (error instanceof RoutineStateError) return { outcome: 'refused', reason: error.code };
    throw error;
  }
}

function validStep(input: RecipeRoutineStep): boolean {
  return isRecord(input) &&
    [input.agentId, input.activationId, input.scheduleKey, input.routineId].every(isOpaqueRoutineId);
}

/** The routine a schedule of a start becomes, derived from the Agent's own row; undefined for an Agent that is gone. */
function derivedRoutineId(store: RecipeRoutineStore, agentId: string, activationId: string, scheduleKey: string): string | undefined {
  const incarnation = store.db.get('SELECT credential_incarnation FROM config_agents WHERE id = ?', agentId)?.credential_incarnation;
  return typeof incarnation === 'string' && incarnation.length > 0
    ? recipeRoutineId(agentId, incarnation, activationId, scheduleKey)
    : undefined;
}

/**
 * The start's own schedule, while the Agent's record still holds this start
 * and lists the schedule with the routine derived for it. The step's
 * `routineId` must be that routine: it is checked, never trusted.
 */
function fenced(store: RecipeRoutineStore, input: RecipeRoutineStep) {
  const read = readActivation(store.config, input.agentId, input.activationId);
  const started = read?.setup.activation.schedules.find(({ key }) => key === input.scheduleKey);
  const waiting = read?.setup.schedules.find(({ key }) => key === input.scheduleKey);
  const routineId = derivedRoutineId(store, input.agentId, input.activationId, input.scheduleKey);
  if (!read || !started || !waiting || !routineId || started.scheduleId !== routineId || input.routineId !== routineId) {
    return undefined;
  }
  return { ...read, activation: read.setup.activation, started, waiting, routineId };
}

function digestOf(input: RecipeRoutineStep, routineId: string, workspaceId: string, channelId: string): string {
  return recipeRoutineActivationDigest(routineId, input.agentId, input.activationId, input.scheduleKey, workspaceId, channelId);
}

/** What a staged routine holds in place of a definition: nothing a reader could learn the waiting schedule from. */
const STAGED_DEFINITION: RoutineDefinitionContent = {
  name: '',
  description: '',
  taskText: '',
  triggerKind: 'schedule',
  scheduleInput: '',
  scheduleJson: '{}',
  timezone: '',
  outputPolicy: 'post',
  authorityMode: 'live_channel_v1',
};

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
  if (!validStep(input) || !isOpaqueRoutineId(input.workspaceId) || !isOpaqueRoutineId(input.actorUserId)) throw invalid();
  return orRefused(() => store.db.transaction((): RecipeRoutineSave => {
    const start = fenced(store, input);
    if (!start) return { outcome: 'fenced' };
    if (store.config.scheduleRoute(input.agentId, start.activation.actorMembershipId) === 'unavailable') refuse('scheduling_unavailable');
    // One schedule in one start is one routine at most, however often this runs.
    const present = store.getRoutine(start.routineId);
    if (present) return { outcome: 'present', routine: present };
    const { channelId, actorMembershipId } = start.activation;
    requireAgentInChannel(store, input.agentId, input.workspaceId, channelId);
    requireFrozenAccounts(store, input.agentId, input.workspaceId, actorMembershipId, start.started.requiredConnectionAccountIds);
    // Checked here so a schedule that cannot start is released now; the activation checks again and is what reserves.
    const at = store.now();
    const projection = normalizeRoutineSchedule(start.waiting.cron, start.waiting.timezone, at);
    definitionOf(start.waiting, projection.schedule.expression, projection.scheduleJson);
    store.assertCapacity(input.workspaceId, channelId, 'schedule', projection.projectedDailyStarts, projection.reservations);
    store.insertRoutine({
      id: start.routineId,
      workspaceId: input.workspaceId,
      channelId,
      destination: { kind: 'channel', channelId },
      creatorUserId: input.actorUserId,
      definition: STAGED_DEFINITION,
      nextRunAt: 0,
      projectedDailyStarts: 0,
      reservations: [],
      actorId: input.actorUserId,
      at,
      sourceVisibility: 'unknown',
      waiting: true,
    });
    // The pending row is what marks the routine as staged, and its digest is what names its start.
    store.insertPendingAuthority(
      start.routineId, 1, digestOf(input, start.routineId, input.workspaceId, channelId), 0, 0, [], at,
    );
    return { outcome: 'saved', routine: store.getRoutine(start.routineId)! };
  }));
}

export function activateRecipeRoutine(store: RecipeRoutineStore, input: RecipeRoutineStep): RecipeRoutineActivation {
  if (!validStep(input)) throw invalid();
  return orRefused(() => store.db.transaction((): RecipeRoutineActivation => {
    const start = fenced(store, input);
    if (!start) return { outcome: 'fenced' };
    const { channelId, actorMembershipId } = start.activation;
    const routine = store.getRoutine(start.routineId);
    // Exactly as staged: any control or edit since, from any build, ends this routine's start.
    if (!routine || routine.deletedAt !== null || routine.state !== 'pending_authority' || routine.version !== 1 ||
        routine.destination.kind !== 'channel' || routine.channelId !== channelId ||
        routine.taskText !== '' || routine.workId !== undefined || routine.bindingId !== undefined ||
        store.config.getAgentScheduleReference(routine.id)) {
      refuse('routine_authority_binding_invalid');
    }
    const pending = store.db.get(
      'SELECT routine_version, destination_binding_digest FROM routine_pending_authority WHERE routine_id = ?',
      routine.id,
    );
    if (!pending || Number(pending.routine_version) !== routine.version ||
        pending.destination_binding_digest !== digestOf(input, routine.id, routine.workspaceId, channelId)) {
      refuse('routine_authority_binding_invalid');
    }
    requireAgentInChannel(store, input.agentId, routine.workspaceId, channelId);
    const frozen = start.started.requiredConnectionAccountIds;
    requireFrozenAccounts(store, input.agentId, routine.workspaceId, actorMembershipId, frozen);
    // The next run counts from now, not from when the routine was staged: a start may finish long after it began.
    const at = store.now();
    const projection = normalizeRoutineSchedule(start.waiting.cron, start.waiting.timezone, at);
    const definition = definitionOf(start.waiting, projection.schedule.expression, projection.scheduleJson);
    store.assertCapacity(
      routine.workspaceId, channelId, 'schedule', projection.projectedDailyStarts, projection.reservations, routine.id,
    );
    // The reference is published with the routine, with the accounts the start froze: none is resolved again.
    store.config.putAgentScheduleReferenceInTransaction({
      scheduleId: routine.id,
      agentId: input.agentId,
      workspaceId: routine.workspaceId,
      channelId,
      destinationKind: 'channel',
      createdByMembershipId: actorMembershipId,
      runsAsMembershipId: actorMembershipId,
      authorityReceiptId: `schedule_authority_${hashRoutineValue(`${routine.id}\0${actorMembershipId}`).slice(0, 32)}`,
      requiredConnectionAccountIds: frozen,
      boundRoutineVersion: routine.version,
      state: 'active',
    }, 0, { kind: 'member', membershipId: actorMembershipId });
    // The task leaves the creator's record for the routine here, and nowhere earlier.
    const written = store.db.run(
      `UPDATE routines SET name = ?, description = ?, task_text = ?, schedule_input = ?, schedule_json = ?,
         timezone = ?, output_policy = ?, state = 'active', next_run_at = ?, projected_daily_starts = ?,
         reservation_windows_json = ?, updated_at = ?
       WHERE id = ? AND version = ? AND state = 'pending_authority'`,
      definition.name, definition.description, definition.taskText, definition.scheduleInput, definition.scheduleJson,
      definition.timezone, definition.outputPolicy, projection.nextRunAt, projection.projectedDailyStarts,
      JSON.stringify(projection.reservations), at, routine.id, routine.version,
    );
    if (written.changes !== 1) refuse('routine_authority_binding_invalid');
    store.replaceReservations(routine.id, projection.reservations);
    store.db.run('DELETE FROM routine_pending_authority WHERE routine_id = ?', routine.id);
    store.ensureRoutineWorkBinding(routine.id, routine.workspaceId, channelId, 'unknown', at);
    store.insertRevision(routine.id, routine.version, definition, routine.creatorUserId, 'operator', null, at, 'admin');
    const active = store.getRoutine(routine.id)!;
    store.appendRoutineAudit(
      `routine:recipe-saved:${routine.id}`, 'routine.created', active,
      routine.creatorUserId, 'operator', null, definitionHash(definition), at,
    );
    // The live schedule and its waiting entry never both exist, and are never both missing.
    const setup = writeActivationStep(
      store.config, input.agentId, start.revision, withoutPendingSchedules(start.setup, new Set([input.scheduleKey])),
    );
    return { outcome: 'activated', routine: active, setup };
  }));
}

export function releaseRecipeRoutines(store: RecipeRoutineStore, input: ReleaseRecipeRoutinesInput): RecipeRoutineRelease {
  if (!isRecord(input) || !isOpaqueRoutineId(input.agentId) || !isOpaqueRoutineId(input.activationId) ||
      (input.scheduleKeys !== undefined && !(Array.isArray(input.scheduleKeys) &&
        input.scheduleKeys.length <= MAX_SCHEDULE_KEYS && input.scheduleKeys.every(isOpaqueRoutineId)))) {
    throw invalid();
  }
  return store.db.transaction((): RecipeRoutineRelease => {
    const start = readActivation(store.config, input.agentId, input.activationId);
    if (!start) return { outcome: 'fenced' };
    const wanted = input.scheduleKeys ? new Set(input.scheduleKeys) : undefined;
    const released = start.setup.activation.schedules.filter(({ key }) => !wanted || wanted.has(key));
    const live = new Set<string>();
    for (const { key, scheduleId } of released) {
      // Only the routine derived for this start's schedule, and only while its pending row holds this start's
      // digest: an ID the record names that is not that routine is never read, and never deleted.
      const routineId = derivedRoutineId(store, input.agentId, input.activationId, key);
      const routine = routineId === scheduleId ? store.getRoutine(scheduleId) : undefined;
      if (!routine || routine.deletedAt !== null) continue;
      const step = { agentId: input.agentId, activationId: input.activationId, scheduleKey: key, routineId: routine.id };
      if (store.deleteStagedRecipeRoutine(
        routine.id, digestOf(step, routine.id, routine.workspaceId, start.setup.activation.channelId), input.agentId,
      )) continue;
      if (routine.state === 'active' && store.config.getAgentScheduleReference(routine.id)?.agentId === input.agentId &&
          !store.db.get('SELECT 1 AS staged FROM routine_pending_authority WHERE routine_id = ?', routine.id)) {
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
