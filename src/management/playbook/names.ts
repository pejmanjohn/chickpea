import { MCP_ERROR_CODES } from '../mcp-v5/conventions.ts';
import { REMOVED_TOOL_NAMES } from '../mcp-v5/removed-v4.ts';
import { managementOperationValibotSchema } from '../schemas.ts';

/**
 * Which names a guide may use: the rules the playbook test holds each
 * section to, and `npm run verify:plugin-guide` holds each of the plugin's
 * skills to, against the tool list of the server it points at. A guide that
 * names a tool its server doesn't list sends the client to "Tool not found".
 */

/** A tool as `tools/list` lists it: only what the rules read. */
export interface ListedTool {
  name: string;
  inputSchema?: unknown;
  outputSchema?: unknown;
  _meta?: { ui?: unknown } | undefined;
}

/** What one server's tool list lets a guide name. */
export interface GuideVocabulary {
  tools: ReadonlySet<string>;
  /** Tools only a card calls. A guide names one only to say never to call it. */
  cardOnly: ReadonlySet<string>;
  /** Every property name and value the schemas list, the error codes, true and false, and the topics. */
  words: ReadonlySet<string>;
  /** The topics `get_guide` serves, as its output schema lists them. */
  topics: readonly string[];
  /** The 4.x tools and operation kinds the list lacks. */
  fourX: readonly string[];
}

export interface GuideFinding {
  /** 1-based, in the text checked. */
  line: number;
  name: string;
  reason: string;
}

export function guideVocabulary(listed: readonly ListedTool[]): GuideVocabulary {
  const tools = new Set(listed.map(({ name }) => name));
  const cardOnly = new Set(listed
    .filter(({ _meta }) => {
      const visibility = (_meta?.ui as { visibility?: unknown } | undefined)?.visibility;
      return Array.isArray(visibility) && !visibility.includes('model');
    })
    .map(({ name }) => name));
  const topic = (listed.find(({ name }) => name === 'get_guide')?.outputSchema as
    { properties?: { topic?: { enum?: unknown } } } | undefined)?.properties?.topic?.enum;
  const topics = Array.isArray(topic) ? topic.filter((each): each is string => typeof each === 'string') : [];
  const words = new Set<string>([...MCP_ERROR_CODES, 'true', 'false', ...topics]);
  for (const { inputSchema, outputSchema } of listed) schemaWords([inputSchema, outputSchema], words);
  const operationKinds = managementOperationValibotSchema.options.map((option) => option.entries.kind.literal);
  const fourX = [...REMOVED_TOOL_NAMES, ...operationKinds].filter((name) => !tools.has(name));
  return { tools, cardOnly, words, topics, fourX };
}

/** Every property name, enum value and const a JSON schema lists, at any depth. */
function schemaWords(schema: unknown, into: Set<string>): void {
  if (Array.isArray(schema)) {
    for (const each of schema) schemaWords(each, into);
  } else if (typeof schema === 'object' && schema !== null) {
    const record = schema as Record<string, unknown>;
    if (typeof record.properties === 'object' && record.properties !== null) {
      for (const key of Object.keys(record.properties)) into.add(key);
    }
    for (const value of [record.const, ...(Array.isArray(record.enum) ? record.enum : [])]) {
      if (typeof value === 'string') into.add(value);
    }
    for (const [key, value] of Object.entries(record)) if (key !== 'description') schemaWords(value, into);
  }
}

const NOT_LISTED = 'no listed tool, and no name or value a listed tool\'s schema lists';

/**
 * Each name in `text` that `vocabulary` doesn't allow, once per line. Give
 * `topic` for a playbook section, which must not hand over to itself.
 */
export function guideFindings(text: string, vocabulary: GuideVocabulary, topic?: string): GuideFinding[] {
  const { tools, cardOnly, words, topics, fourX } = vocabulary;
  const listed = (name: string) => tools.has(name) || words.has(name);
  const lineStarts = [...text.matchAll(/^/gm)].map(({ index }) => index);
  const findings = new Map<string, GuideFinding>();
  const find = (index: number, name: string, reason: string) => {
    const line = lineStarts.findLastIndex((start) => start <= index) + 1;
    if (!findings.has(`${line} ${name}`)) findings.set(`${line} ${name}`, { line, name, reason });
  };

  for (const name of fourX) {
    for (const { index } of text.matchAll(new RegExp(`\\b${name}\\b`, 'g'))) find(index, name, 'a 4.x name');
  }
  for (const { 0: word, index } of text.matchAll(/\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/g)) {
    if (!listed(word)) find(index, word, NOT_LISTED);
  }
  for (const { 1: span = '', index } of text.matchAll(/`([A-Za-z_][\w-]*(?:\.[A-Za-z_]\w*)*)`/g)) {
    for (const part of span.split('.')) {
      if (!listed(part)) find(index, part, part === span ? NOT_LISTED : `in \`${span}\`, ${NOT_LISTED}`);
    }
  }
  for (const [at, line] of text.split('\n').entries()) {
    for (const name of cardOnly) {
      if (line.includes(`\`${name}\``) && !/\b(Don't|don't|Never|never) call\b/.test(line)) {
        find(lineStarts[at]!, name, 'a card-only tool, named outside a line that says never to call it');
      }
    }
  }
  for (const { 1: named = '', index } of text.matchAll(/`get_guide` topic `([^`]+)`/g)) {
    if (!topics.includes(named)) find(index, named, 'no topic get_guide serves');
    if (named === topic) find(index, named, 'the topic of the section that names it');
  }
  for (const { index } of text.matchAll(/`get_guide`(?! topic `)/g)) {
    find(index, 'get_guide', 'named without a topic: write `get_guide` topic `name`');
  }
  return [...findings.values()].sort((a, b) => a.line - b.line);
}
