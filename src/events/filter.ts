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
const text = v.pipe(v.string(), v.minLength(1), v.maxLength(200));

const condition = v.variant('op', [
  /** Compared as text, because whoever writes it cannot see if the sender's `7` is a number. */
  v.strictObject({ path, op: v.picklist(['is', 'is_not', 'contains']), value: text }),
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
  return takesType(filter, type) && filter.conditions.every((rule) => holds(rule, payload));
}

/** What each part of a filter makes of an event, for whoever wrote it. The event is taken when all of it is true. */
export function explainEventFilter(filter: EventFilter, type: string, payload: unknown):
{ type: boolean; conditions: { holds: boolean; missing: boolean }[] } {
  return {
    type: takesType(filter, type),
    conditions: filter.conditions.map((rule) => ({
      holds: holds(rule, payload), missing: !some(valuesAt(payload, rule.path), () => true) })),
  };
}

function takesType({ types }: EventFilter, type: string): boolean {
  return types.length === 0 || types.some((wanted) =>
    wanted.endsWith('.*') ? type.startsWith(wanted.slice(0, -1)) : type === wanted);
}

function holds(rule: EventFilter['conditions'][number], payload: unknown): boolean {
  const values = valuesAt(payload, rule.path);
  switch (rule.op) {
    case 'is': return some(values, (value) => textOf(value) === rule.value);
    case 'is_not': return !some(values, (value) => textOf(value) === rule.value);
    case 'contains': return some(values, (value) => textOf(value)?.includes(rule.value) === true);
    case 'exists': return some(values, (value) => value !== null);
  }
}

/** Hashed, because the key is the sender's text. Undefined when the event has none, so it is handled alone. */
export function correlationHash(at: string, payload: unknown): string | undefined {
  for (const key of valuesAt(payload, at)) {
    if ((typeof key === 'string' && key !== '') || typeof key === 'number') {
      return createHash('sha256').update(`event-correlation\0${typeof key}\0${String(key)}`).digest('hex');
    }
  }
  return undefined;
}

/**
 * Every value at the path, however many. A condition that says what must not
 * be there is only true of all of them, so none may be left out. The body is
 * bounded where it is received, and each of its values is visited once.
 */
function* valuesAt(payload: unknown, at: string): Iterable<unknown> {
  let found = items(payload);
  for (const name of at.split('.')) found = named(found, name);
  yield* found;
}

function* named(values: Iterable<unknown>, name: string): Iterable<unknown> {
  for (const value of values) if (isRecord(value) && Object.hasOwn(value, name)) yield* items(value[name]);
}

/** A value, or what a list holds, lists in lists included. A stack, since a sender may nest them deeper than calls can. */
function* items(value: unknown): Iterable<unknown> {
  const stack = [value];
  while (stack.length) {
    const next = stack.pop();
    if (!Array.isArray(next)) yield next;
    else for (let index = next.length - 1; index >= 0; index -= 1) stack.push(next[index]);
  }
}

const textOf = (value: unknown) => ['string', 'number', 'boolean'].includes(typeof value) ? String(value) : undefined;

function some(values: Iterable<unknown>, matches: (value: unknown) => boolean): boolean {
  for (const value of values) if (matches(value)) return true;
  return false;
}
