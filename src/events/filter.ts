/**
 * Which events a trigger takes, decided before any model is called. Conditions
 * are data the owner saved: a path, a comparison and a value. Nothing is
 * evaluated, and a path reads only an object's own properties.
 */
import { createHash } from 'node:crypto';

import * as v from 'valibot';

import { isRecord } from '../security/content-validation.ts';

const segment = '[A-Za-z0-9_$-]{1,64}';
/** `pull_request.head.ref`. A list on the way is read through, so `labels.name` is every label's name. */
const path = v.pipe(v.string(), v.regex(new RegExp(`^${segment}(?:\\.${segment}){0,7}$`)));
const scalar = v.union([v.pipe(v.string(), v.maxLength(200)), v.number(), v.boolean()]);

const condition = v.variant('op', [
  v.strictObject({ path, op: v.picklist(['is', 'is_not']), value: scalar }),
  v.strictObject({ path, op: v.literal('contains'), value: v.pipe(v.string(), v.minLength(1), v.maxLength(200)) }),
  v.strictObject({ path, op: v.literal('exists') }),
]);

export const eventFilterSchema = v.strictObject({
  /** Exact, or a prefix ending in `.*`. None means every type. */
  types: v.pipe(v.array(v.pipe(v.string(), v.regex(/^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,99}(?:\.\*)?$/))), v.maxLength(30)),
  /** All must hold. */
  conditions: v.pipe(v.array(condition), v.maxLength(5)),
});
export type EventFilter = v.InferOutput<typeof eventFilterSchema>;
export const eventPathSchema = path;

export function matchesEventFilter(filter: EventFilter, type: string, payload: unknown): boolean {
  const typed = filter.types.length === 0 || filter.types.some((wanted) =>
    wanted.endsWith('.*') ? type.startsWith(wanted.slice(0, -1)) : type === wanted);
  return typed && filter.conditions.every((rule) => {
    const values = valuesAt(payload, rule.path);
    switch (rule.op) {
      case 'is': return values.includes(rule.value);
      case 'is_not': return !values.includes(rule.value);
      case 'contains': return values.some((value) => typeof value === 'string' && value.includes(rule.value));
      case 'exists': return values.some((value) => value !== null);
    }
  });
}

/** Hashed, because the key is the sender's text. Undefined when the event has none, so it is handled alone. */
export function correlationHash(at: string, payload: unknown): string | undefined {
  const key = valuesAt(payload, at).find((value) => (typeof value === 'string' && value !== '') || typeof value === 'number');
  return key === undefined ? undefined : createHash('sha256').update(`event-correlation\0${typeof key}\0${String(key)}`).digest('hex');
}

const MAX_VALUES = 1_000;

function valuesAt(payload: unknown, at: string): unknown[] {
  let found: unknown[] = [payload];
  for (const name of at.split('.')) {
    found = flat(found).flatMap((value) => isRecord(value) && Object.hasOwn(value, name) ? [value[name]] : []);
  }
  return flat(found);
}

const flat = (values: unknown[]) => values.flat(3).slice(0, MAX_VALUES);
