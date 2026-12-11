/**
 * The routine store's shapes for starting a recipe's waiting schedules
 * (docs/design/agent-recipes.md, "A start is a fenced activation"), imported
 * only as types so Worker startup never loads them.
 */
import type { AgentPendingSetupRead } from '../config/agent-pending-setup.ts';
import type { RoutineDefinition } from './types.ts';

/**
 * One schedule of one start. A step writes only while the Agent's record still
 * holds this start and lists this schedule, and only for the routine the store
 * derives from the Agent, the start and the schedule (`recipeRoutineId`).
 */
export interface RecipeRoutineStep {
  agentId: string;
  /** The fence: the start's random ID, as the Agent's record holds it. */
  activationId: string;
  scheduleKey: string;
  /** The routine this schedule becomes in this start, and in no other. The store derives it and refuses a step that names any other. */
  routineId: string;
}

export interface SaveRecipeRoutineInactiveInput extends RecipeRoutineStep {
  workspaceId: string;
  /** The Chickpea user of the start's frozen member, whom the routine and its first revision name. */
  actorUserId: string;
}

/**
 * `fenced`: the start was resolved, cancelled or replaced, or no longer lists
 * the schedule, and nothing was written. `refused`: the start stands and a
 * check failed, and nothing was written; the caller releases the schedule.
 */
export type RecipeRoutineSave =
  | { outcome: 'saved' | 'present'; routine: RoutineDefinition }
  | { outcome: 'fenced' }
  | { outcome: 'refused'; reason: string };

export type RecipeRoutineActivation =
  | { outcome: 'activated'; routine: RoutineDefinition; setup: AgentPendingSetupRead }
  | { outcome: 'fenced' }
  | { outcome: 'refused'; reason: string };

export interface ReleaseRecipeRoutinesInput {
  agentId: string;
  activationId: string;
  /** The schedules to release back to waiting. Omitted, the whole start is cancelled. */
  scheduleKeys?: string[];
}

export type RecipeRoutineRelease =
  | { outcome: 'released'; setup: AgentPendingSetupRead }
  | { outcome: 'fenced' };

/** The store's recipe methods, which load their side on first use (recipe-store.ts). New, with no fallback: a store on older code rejects the call and runs nothing. */
export interface RoutineRecipeStore {
  /**
   * Step 2 of a start: the routine staged in `pending_authority`, in one
   * transaction. It holds no name, task or schedule and no Agent reference,
   * so `routine` here is body-free.
   */
  saveRecipeRoutineInactive(input: SaveRecipeRoutineInactiveInput): Promise<RecipeRoutineSave>;
  /** Step 3: the routine's task, its first revision and its Agent reference with the frozen accounts written, the routine active and its waiting entry gone, in one transaction. */
  activateRecipeRoutine(input: RecipeRoutineStep): Promise<RecipeRoutineActivation>;
  /** Removes the routines the start staged and takes them out of the start, in one transaction. */
  releaseRecipeRoutines(input: ReleaseRecipeRoutinesInput): Promise<RecipeRoutineRelease>;
}

export type RecipeRoutineRpcRequest =
  | { kind: 'save_inactive'; input: SaveRecipeRoutineInactiveInput }
  | { kind: 'activate'; input: RecipeRoutineStep }
  | { kind: 'release'; input: ReleaseRecipeRoutinesInput };

export type RecipeRoutineRpcResponse =
  | { kind: 'saved'; result: RecipeRoutineSave }
  | { kind: 'activated'; result: RecipeRoutineActivation }
  | { kind: 'released'; result: RecipeRoutineRelease };
