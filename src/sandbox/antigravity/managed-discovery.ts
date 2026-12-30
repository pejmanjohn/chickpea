import { isDeepStrictEqual } from 'node:util';
import {
  DISCOVER_MANAGED_READS as DISCOVER, INVOKE_MANAGED_READ as INVOKE, readText, type ApprovedReadCatalog,
} from './read-catalog.ts';

const PAGE_SIZE = 8;
const menu = [
  {
    name: DISCOVER,
    description: 'Find managed reads by name or description using short search terms. For another page, repeat the query ' +
      'with nextCursor as cursor. Each search uses one read. Use invoke_managed_read for actual results.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['query'],
      properties: { query: { type: 'string', minLength: 1, maxLength: 128 }, cursor: { type: 'integer', minimum: 1 } },
    },
  },
  {
    name: INVOKE,
    description: 'Run a managed read listed by discover_managed_reads this turn. Use the exact name and supply args ' +
      'matching its entire inputSchema. Use only listed resource handles.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['name', 'args'],
      properties: { name: { type: 'string', minLength: 1, maxLength: 128 }, args: { type: 'object' } },
    },
  },
];

type Tool = ApprovedReadCatalog['tools'][number];
type Data = Record<string, unknown>;
const object = (value: unknown): value is Data => !!value && typeof value === 'object' &&
  (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
const present = (value: unknown, limit: number): value is string =>
  typeof value === 'string' && !!value.trim() && value.length <= limit;
const normalize = (text: string) => text.trim().toLowerCase().replace(/\s+/g, ' ');

function unavailable(): never {
  throw new Error('Managed read discovery unavailable.');
}

function declarations(toolkits: readonly string[]): Tool[] {
  const tools: Tool[] = structuredClone(menu);
  const names = [...new Set(toolkits.map(name => name.trim()))].sort();
  if (names.length) {
    const prefix = tools[0]!.description + ' Available toolkits include ';
    const shown: string[] = [];
    for (const name of names) {
      if ((prefix + [...shown, name].join(', ') + '.').length > 1024) break;
      shown.push(name);
    }
    if (shown.length) tools[0]!.description = prefix + shown.join(', ') + '.';
  }
  return tools;
}

function pageText(tools: Tool[], nextCursor?: number) {
  return JSON.stringify({ tools, more: nextCursor !== undefined, nextCursor });
}

type ToolkitFor = (name: string) => string | undefined;

// Snapshot only the approved guest declarations. A schema must survive the
// wire format intact and fit in one complete result, including pagination.
function indexTools(tools: ApprovedReadCatalog['tools'], toolkitFor?: ToolkitFor) {
  if (!tools.length) return unavailable();
  const seen = new Set<string>([DISCOVER, INVOKE]);
  const entries: { tool: Tool; search: string; toolkit: string }[] = [];
  for (const { name, description, inputSchema } of tools) {
    if (!present(name, 128) || seen.has(name) || !present(description, 1024) ||
        !object(inputSchema) || inputSchema.type !== 'object' ||
        object(inputSchema.properties) && Object.hasOwn(inputSchema.properties, 'toolSummary')) return unavailable();
    seen.add(name);
    let schema: Data;
    try { schema = JSON.parse(JSON.stringify(inputSchema)); }
    catch { return unavailable(); }
    const tool = { name, description, inputSchema: schema };
    if (!isDeepStrictEqual(schema, inputSchema) ||
        !readText(pageText([tool], tools.length > 1 ? tools.length - 1 : undefined))) return unavailable();
    // Toolkit IDs can differ from their tool prefix (googlecalendar vs google_calendar).
    const toolkit = normalize(toolkitFor?.(name) ?? '');
    entries.push({ tool, toolkit, search: normalize([name, description, toolkit].join(' ')) });
  }
  return entries.sort((a, b) => a.tool.name < b.tool.name ? -1 : a.tool.name > b.tool.name ? 1 : 0);
}

function page(entries: ReturnType<typeof indexTools>, query: string, start: number) {
  const terms = query.split(' ');
  const matches = entries.filter(({ search }) => terms.every(term => search.includes(term)));
  // Prefer an advertised toolkit over incidental matches in other tools' descriptions.
  matches.sort((a, b) => Number(b.toolkit === query) - Number(a.toolkit === query));
  const exact = matches.findIndex(({ tool }) => normalize(tool.name) === query);
  if (exact > 0) matches.unshift(...matches.splice(exact, 1));
  const tools: Tool[] = [];
  let next = start;
  while (next < matches.length && tools.length < PAGE_SIZE) {
    const tool = matches[next]!.tool;
    if (!readText(pageText([...tools, tool], next + 1 < matches.length ? next + 1 : undefined))) break;
    tools.push(tool);
    next++;
  }
  const nextCursor = next < matches.length ? next : undefined;
  return { tools, nextCursor, output: pageText(tools, nextCursor) };
}

/** One turn, one host-selected managed family. The caller checks live access
 * to every page before publishing it and validates each resolved invocation
 * with the original managed reader. This index never runs or approves a read. */
export function indexManaged(tools: ApprovedReadCatalog['tools'], toolkits: readonly string[], toolkitFor?: ToolkitFor) {
  const entries = indexTools(tools, toolkitFor);
  const listed = new Set<string>();
  const pages = new Map<string, { nextCursor: number | undefined }>();

  function lookup(input: Data) {
    if (!object(input) || !Object.hasOwn(input, 'query') || !present(input.query, 128) ||
        Object.keys(input).some(key => key !== 'query' && key !== 'cursor')) return;
    const query = normalize(input.query);
    const previous = pages.get(query);
    let start = 0;
    if (Object.hasOwn(input, 'cursor')) {
      if (typeof input.cursor !== 'number' || input.cursor !== previous?.nextCursor) return;
      start = input.cursor;
    }
    const result = page(entries, query, start);
    const names = result.tools.map(item => item.name);
    return {
      names,
      output: result.output,
      publish() {
        // Another completed page for this query retires any older preparation.
        if (pages.get(query) !== previous) return unavailable();
        pages.set(query, { nextCursor: result.nextCursor });
        for (const item of result.tools) listed.add(item.name);
      },
    };
  }

  function resolve(input: Data) {
    if (!object(input) || Object.keys(input).length !== 2 ||
        !Object.hasOwn(input, 'name') || !Object.hasOwn(input, 'args')) return;
    const { name, args } = input;
    if (typeof name !== 'string' || !listed.has(name) || !object(args)) return;
    return { name, args: structuredClone(args) };
  }

  return { tools: declarations(toolkits), lookup, resolve };
}
