import * as v from 'valibot';

import { ROUTINE_LIMITS } from '../routines/limits.ts';
import { parseRuntimePlanV2, type RuntimePlanV2 } from './runtime-plan.ts';

/**
 * The routine execution agent's creation-data contract, kept apart from the
 * agent module so the routine executor can read envelopes without evaluating
 * the turn runtime; the agent itself is loaded on demand.
 */
export const ROUTINE_RESULT_DATA_NAME = 'routineResult';

export interface RoutineExecutionInitialData {
  runtimePlan: RuntimePlanV2;
  requestedModel: string;
  /**
   * How many events the prompt holds. Present exactly on a run they started,
   * which may use less than a scheduled run (docs/design/event-triggers.md). A
   * release that does not know it refuses these data, so it never gives the
   * run a schedule's tools.
   */
  events?: number;
  connectorUsageCorrelation?: {
    operationId: string;
    runId?: string;
  };
}

/** Outside text reaches an event run, so its plan grants nothing that acts beyond its saved connections and the web. */
export function eventRunPlanAllowed(plan: RuntimePlanV2): boolean {
  // Website logins need the browser: the plan's own reader refuses them without one.
  return plan.repositories.length === 0 && !plan.codingWorkspace && !plan.browserCapability && !plan.imageCapability?.filled;
}

export function parseRoutineExecutionInitialData(value: unknown): RoutineExecutionInitialData {
  const parsed = v.safeParse(v.strictObject({
    runtimePlan: v.unknown(),
    requestedModel: v.pipe(v.string(), v.minLength(3), v.maxLength(240)),
    events: v.exactOptional(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(ROUTINE_LIMITS.eventsPerRun))),
    connectorUsageCorrelation: v.optional(v.strictObject({
      operationId: v.pipe(v.string(), v.regex(/^[A-Za-z0-9][A-Za-z0-9:._/@-]{0,255}$/)),
      runId: v.optional(v.pipe(
        v.string(),
        v.regex(/^[A-Za-z0-9][A-Za-z0-9:._/@-]{0,255}$/),
      )),
    })),
  }), value);
  if (!parsed.success) throw new Error('Routine execution creation data is invalid.');
  // Queued envelopes from before artifact threads were frozen carry a
  // synthetic due-time conversation stamp; never let it become a thread.
  const runtimePlan = parseRuntimePlanV2(parsed.output.runtimePlan, { legacyArtifactThread: 'none' });
  if (runtimePlan.conversation.surface === 'test') throw new Error('A routine cannot run a test run plan.');
  if (parsed.output.events && !eventRunPlanAllowed(runtimePlan)) {
    throw new Error('An event run cannot use what its plan grants.');
  }
  return {
    runtimePlan,
    requestedModel: parsed.output.requestedModel,
    ...(parsed.output.events ? { events: parsed.output.events } : {}),
    ...(parsed.output.connectorUsageCorrelation
      ? {
          connectorUsageCorrelation: {
            operationId: parsed.output.connectorUsageCorrelation.operationId,
            ...(parsed.output.connectorUsageCorrelation.runId
              ? { runId: parsed.output.connectorUsageCorrelation.runId }
              : {}),
          },
        }
      : {}),
  };
}
