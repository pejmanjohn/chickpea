import fixture from '../fixtures/released-plans/fields.json' with { type: 'json' };
import type { FlueSettlementCheckpointV1 } from '../../src/slack/turn-job-types.ts';

/** workerd quotes the method name and ends with a period. */
export function missingMethodError(name: string) {
  return new TypeError(`The RPC receiver does not implement the method "${name}".`);
}

// Generated from the released readers. Current parsers still validate values.
export function releasedFields(name: keyof typeof fixture.fields, value: unknown) {
  const allowed = fixture.fields[name];
  for (const key of Object.keys(value as object)) {
    if (!allowed.includes(key)) throw new Error(`${name} has unknown field ${key}.`);
  }
}

export function releasedSettlement(value: FlueSettlementCheckpointV1) {
  releasedFields('Flue settlement', value);
  if (value.outcome === 'completed') releasedFields('Flue settled result', value.result);
  return value;
}

export function releasedPlan(value: unknown) {
  releasedFields('runtime plan', value);
}
