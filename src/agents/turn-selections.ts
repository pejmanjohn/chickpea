import type { RuntimePlanV2 } from './runtime-plan.ts';

// A fresh admission and its staged copy can reuse the two positive key
// checks. A plan alone (including any held or pre-routing plan) cannot.
// Keep this evidence out of the plan, revision, creation data and signal.
const admitted = new WeakSet<object>();
const implicit = Object.freeze({ version: 1, anthropic: 'implicit', openai: 'implicit' } as const);

export function rememberImplicitKeys(plan: object) { admitted.add(plan); }
export function hasImplicitKeys(plan: object) { return admitted.has(plan); }
export function turnSelections(plan: RuntimePlanV2) {
  return plan.toolSelections ?? (hasImplicitKeys(plan) ? implicit : undefined);
}
