import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

import type { z } from 'zod';

import { FIVE_ZERO_TOOL_NAMES, FIVE_ZERO_TOOLS, type FiveZeroToolName } from '../src/management/mcp-v5/tools.ts';
import { resolvedForm, type SurfaceFixture } from './helpers/mcp-surface.ts';

/**
 * The management MCP surface only adds. Installed plugins learned the
 * surface ChatGPT plugin 1.0.0 shipped with, which the fixture holds, and
 * ChatGPT keeps a changed tool's old definition live until the new one
 * passes review. So every tool the floor lists stays listed, and every input
 * its schemas accept, this commit accepts: no field removed or retyped, no
 * enum member dropped, no new required field, no tighter limit. The floor
 * comes from the fixture, which is never rewritten; the current surface is
 * this commit, so nothing about it is stored.
 */
const FIXTURE = new URL('./fixtures/mcp-v5/directory-1.0.json', import.meta.url);

type JsonSchema = Record<string, any>;

/** A value for each pattern the floor's input schemas use. */
const PATTERN_SAMPLES: Readonly<Record<string, string>> = {
  '^[a-z0-9][a-z0-9_-]{0,127}$': 'agent_support',
  '^[a-z0-9]+(?:-[a-z0-9]+)*$': 'weekly-report',
  '^(?:(?:\\d\\d[2468][048]|\\d\\d[13579][26]|\\d\\d0[48]|[02468][048]00|[13579][26]00)-02-29|\\d{4}-(?:(?:0[13578]|1[02])-(?:0[1-9]|[12]\\d|3[01])|(?:0[469]|11)-(?:0[1-9]|[12]\\d|30)|(?:02)-(?:0[1-9]|1\\d|2[0-8])))T(?:(?:[01]\\d|2[0-3]):[0-5]\\d:[0-5]\\d(?:\\.\\d+)?(?:Z|([+-](?:[01]\\d|2[0-3]):[0-5]\\d)))$': '2026-11-30T12:00:00Z',
  '^[^/]+\\/.+$': 'acme/support-docs',
  '^[a-f0-9]{16}$': '0123456789abcdef',
  '^\\/(?!\\/)\\S*$': '/v1/orders',
  '^wl_[a-f0-9]{32}$': `wl_${'0'.repeat(32)}`,
  '^[A-Za-z0-9_.-]+\\/(?:[A-Za-z0-9_.-]+|\\*)$': 'acme/support-docs',
};

const FORMAT_SAMPLES: Readonly<Record<string, string>> = {
  'date-time': '2026-11-30T12:00:00.000Z',
  uri: 'https://api.example.com/v1',
};

/**
 * Valid inputs the schemas alone cannot lead to, because a rule ties two
 * fields together: connect_service takes service or custom, custom takes a
 * version, and each kind of custom connection takes its own fields.
 */
const SEEDS: Readonly<Record<string, readonly Record<string, unknown>[]>> = {
  connect_service: [
    {
      agentId: 'agent_support', version: '0123456789abcdef', idempotencyKey: 'seed-api',
      custom: { kind: 'api', name: 'Statusboard API', hosts: ['api.example.com'] }, checkPath: '/v1/status',
    },
    {
      agentId: 'agent_support', version: '0123456789abcdef', idempotencyKey: 'seed-mcp',
      custom: { kind: 'mcp', name: 'Docs MCP', url: 'https://mcp.example.com/mcp', auth: 'key' },
    },
  ],
};

/** At most this many values of one field go into its object's samples, so nested objects stay small. */
const FIELD_SAMPLES = 16;

/**
 * Values `schema` accepts: each enum member and branch, each optional field
 * alone, every field at once, and strings, numbers and lists at their
 * smallest and largest. Not every one passes a rule JSON Schema cannot
 * state, such as one field requiring another (`refusal`).
 */
function samples(schema: JsonSchema): unknown[] {
  if ('const' in schema) return [schema.const];
  if (Array.isArray(schema.enum)) return [...schema.enum];
  const branches = schema.anyOf ?? schema.oneOf;
  if (Array.isArray(branches)) return branches.flatMap((branch: JsonSchema) => samples(branch));
  const types: string[] = Array.isArray(schema.type) ? schema.type : schema.type === undefined ? ['string'] : [schema.type];
  return types.flatMap((type) => typed(type, schema));
}

function typed(type: string, schema: JsonSchema): unknown[] {
  switch (type) {
    case 'null': return [null];
    case 'boolean': return [true, false];
    case 'integer':
    case 'number': {
      const low = schema.minimum ?? (schema.exclusiveMinimum !== undefined ? schema.exclusiveMinimum + 1 : 1);
      const high = schema.maximum ?? (schema.exclusiveMaximum !== undefined ? schema.exclusiveMaximum - 1 : undefined);
      return high === undefined ? [low] : [low, high];
    }
    case 'string': return strings(schema);
    case 'array': return arrays(schema);
    case 'object': return objects(schema);
    default: throw new Error(`no samples for type ${type}`);
  }
}

function strings(schema: JsonSchema): string[] {
  if (typeof schema.pattern === 'string') {
    const sample = PATTERN_SAMPLES[schema.pattern];
    assert.ok(sample !== undefined, `add a sample for the pattern ${schema.pattern}`);
    return [sample];
  }
  if (typeof schema.format === 'string') {
    const sample = FORMAT_SAMPLES[schema.format];
    assert.ok(sample !== undefined, `add a sample for the format ${schema.format}`);
    return [sample];
  }
  const shortest = Math.max(schema.minLength ?? 1, 1);
  const longest = schema.maxLength ?? shortest;
  return [...new Set([shortest, longest])].map((length) => 'a'.repeat(length));
}

/** Each item sample alone, as few times as the list allows and as many. */
function arrays(schema: JsonSchema): unknown[][] {
  const items = samples(schema.items ?? {});
  const fewest = schema.minItems ?? 0;
  const most = schema.maxItems ?? Math.max(fewest, 1);
  const copies = (item: unknown, count: number) => Array.from({ length: count }, () => item);
  return [
    ...fewest === 0 ? [[]] : [],
    ...items.map((item) => copies(item, Math.max(fewest, 1))),
    ...items.map((item) => copies(item, most)),
  ];
}

function objects(schema: JsonSchema): Record<string, unknown>[] {
  const properties: Record<string, JsonSchema> = schema.properties ?? {};
  const required = new Set<string>(schema.required ?? []);
  const first = Object.fromEntries(Object.entries(properties).map(([key, property]) => [key, samples(property).slice(0, FIELD_SAMPLES)]));
  const base = Object.fromEntries([...required].map((key) => [key, first[key]![0]]));
  const found: Record<string, unknown>[] = [base, { ...base, ...Object.fromEntries(Object.entries(first).map(([key, values]) => [key, values[0]])) }];
  for (const [key, values] of Object.entries(first)) {
    for (const value of values) found.push({ ...base, [key]: value });
  }
  if (typeof schema.additionalProperties === 'object' && schema.additionalProperties !== null) {
    for (const value of samples(schema.additionalProperties)) found.push({ ...base, sample_key: value });
  }
  return found;
}

/**
 * Inputs one change from `seed`: each optional field left out, and each
 * field given each of its samples, inside nested objects and lists too.
 */
function mutations(schema: JsonSchema, seed: unknown): unknown[] {
  if (Array.isArray(seed) && schema.type === 'array') {
    return seed.length === 0 ? samples(schema) : mutations(schema.items ?? {}, seed[0]).map((item) => [item, ...seed.slice(1)]);
  }
  if (typeof seed !== 'object' || seed === null || schema.type !== 'object') return samples(schema).slice(0, FIELD_SAMPLES);
  const record = seed as Record<string, unknown>;
  const required = new Set<string>(schema.required ?? []);
  const found: unknown[] = [];
  for (const [key, property] of Object.entries<JsonSchema>(schema.properties ?? {})) {
    if (key in record && !required.has(key)) {
      const { [key]: _left, ...without } = record;
      found.push(without);
    }
    const values = key in record ? mutations(property, record[key]) : samples(property).slice(0, FIELD_SAMPLES);
    for (const value of values) found.push({ ...record, [key]: value });
  }
  return found;
}

/**
 * Why the current tool refuses an input the floor's schema accepts, or
 * nothing. A refusal by a rule that ties fields together (a zod refinement,
 * code `custom`) is not one: JSON Schema cannot state such a rule, so the
 * floor's schema accepts inputs its own tool refused by one too.
 */
function refusal(input: z.ZodType, value: unknown): string | undefined {
  const parsed = input.safeParse(value);
  if (parsed.success || parsed.error.issues.every((issue) => issue.code === 'custom')) return undefined;
  return parsed.error.issues.map((issue) => `${issue.path.join('.')} ${issue.message}`).join('; ');
}

/** Each tool's input schema in the floor, from every client the fixture holds: one per tool. */
async function floorInputs(): Promise<Map<string, JsonSchema>> {
  const fixture = JSON.parse(await readFile(FIXTURE, 'utf8')) as SurfaceFixture;
  const inputs = new Map<string, JsonSchema>();
  for (const { surface } of Object.values(fixture.clients)) {
    const { tools } = resolvedForm(surface, fixture.shared) as { tools: Array<{ name: string; inputSchema: JsonSchema }> };
    for (const { name, inputSchema } of tools) {
      const known = inputs.get(name);
      if (known) assert.deepEqual(known, inputSchema, `${name} lists one input schema to every client`);
      inputs.set(name, inputSchema);
    }
  }
  return inputs;
}

test('every tool the floor lists is still listed', async () => {
  const listed = new Set<string>(FIVE_ZERO_TOOL_NAMES);
  for (const name of (await floorInputs()).keys()) assert.ok(listed.has(name), `the surface dropped ${name}`);
});

test('every input the floor\'s schemas accept is still accepted', async () => {
  const refused: string[] = [];
  for (const [name, inputSchema] of await floorInputs()) {
    const { input } = FIVE_ZERO_TOOLS[name as FiveZeroToolName];
    const failures: string[] = [];
    const check = (value: unknown) => {
      const why = refusal(input, value);
      if (why !== undefined) failures.push(`${name} ${JSON.stringify(value)}: ${why}`);
    };
    // The samples and seeds, then every input one change from one the tool takes whole.
    const seeds = [...samples(inputSchema), ...SEEDS[name] ?? []];
    const seen = new Set(seeds.map((value) => JSON.stringify(value)));
    seeds.forEach(check);
    const taken = seeds.filter((value) => input.safeParse(value).success);
    assert.ok(taken.length > 0 || failures.length > 0, `no generated input for ${name} passes its rules; add a seed`);
    for (const seed of taken) {
      for (const value of mutations(inputSchema, seed)) {
        const key = JSON.stringify(value);
        if (seen.has(key)) continue;
        seen.add(key);
        check(value);
      }
    }
    refused.push(...failures.slice(0, 2));
  }
  assert.deepEqual(refused, [], 'the surface refuses input the floor accepts (the first two per tool)');
});

test('the samples follow the schemas they come from', () => {
  for (const [pattern, sample] of Object.entries(PATTERN_SAMPLES)) assert.match(sample, new RegExp(pattern));
  assert.deepEqual(samples({ type: 'object', properties: { mode: { type: 'string', enum: ['a', 'b'] }, n: { type: 'integer', minimum: 1, maximum: 5 } }, required: ['mode'] }), [
    { mode: 'a' }, { mode: 'a', n: 1 }, { mode: 'a' }, { mode: 'b' }, { mode: 'a', n: 1 }, { mode: 'a', n: 5 },
  ]);
});
