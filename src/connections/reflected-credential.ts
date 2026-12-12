/**
 * What an MCP server sends back is kept in the clear: a connection's tools
 * and the account it works as. A server can put the credential it was sent
 * into either, so each field is kept only once it is read against that
 * credential, before anything shortens or projects it.
 */
import type { McpDiscoveryResult } from '../config/mcp-test.ts';
import type { McpConnectionIdentity } from '../config/types.ts';
import { basicHeaderSecrets, type KeyQueryParam } from './key-sending.ts';
import { MIN_REDACTED_SECRET_LENGTH } from './response.ts';

/** What a request to an MCP server carried its credential in, and the public URL it was for. */
export interface SentCredential {
  headers: Readonly<Record<string, string>>;
  query?: readonly KeyQueryParam[] | undefined;
  serverUrl?: string | undefined;
  url?: string | undefined;
}

const PERCENT_ROUNDS = 3;
const NESTED_ENCODINGS = 2;
const MAX_READ_CHARS = 65_536;
const MAX_DEPTH = 32;
const MIN_TOKEN_CHARS = 8;

/**
 * The credential as a request carried it, lower-cased: each header value,
 * whole, without its scheme and as Basic's username and password, each query
 * value, and the secret URL with each part of it the public URL doesn't show.
 * A header's last characters stand for a key sent after a prefix that ends in
 * no space, which is not told apart from the key.
 */
export async function sentCredentialForms(sent: SentCredential): Promise<string[]> {
  const values = [
    ...Object.entries(sent.headers).flatMap(([name, value]) => {
      const key = value.trim().split(/\s+/).at(-1)!;
      return [
        value, key, ...basicHeaderSecrets(name, value),
        ...(key.length > MIN_REDACTED_SECRET_LENGTH ? [key.slice(-MIN_REDACTED_SECRET_LENGTH)] : []),
      ];
    }),
    ...(sent.query ?? []).map(({ value }) => value),
    ...(sent.serverUrl ? [
      sent.serverUrl,
      sent.serverUrl.slice(new URL(sent.serverUrl).origin.length),
      ...(sent.url ? (await import('./server-url.ts')).serverUrlSecrets(sent.serverUrl, sent.url) : []),
    ] : []),
  ];
  return [...new Set(values.map((value) => value.trim().toLowerCase()).filter(Boolean))];
}

/** Reads what a server sent against the credential it was sent. */
export interface CredentialScreen {
  /**
   * Whether any string, number or key in `value` holds the credential in any
   * case: as sent, percent-encoded up to three times over, with JSON's
   * escapes, or inside a base64, base64url or hex run, nested twice at most.
   * Text that cannot be read that far, by its size, depth or escapes still
   * left, counts as holding it.
   */
  holds(value: unknown): boolean;
  /**
   * `holds`, for a tool's input schema. A JSON Schema keyword as a property
   * name and a JSON Schema type name as `type`'s value are the schema's own
   * words, not the server's, so a key that is a short common word is not read
   * into them. Every other name and value is read as `holds` reads it.
   */
  schemaHolds(schema: unknown): boolean;
}

/** JSON Schema's keywords and the fields of the projection a listing stores, which name parts of a schema. */
const SCHEMA_KEYWORDS = new Set([
  '$schema', '$id', '$ref', '$defs', '$comment', '$anchor', '$dynamicRef', '$dynamicAnchor', 'definitions', 'type',
  'properties', 'required', 'items', 'prefixItems', 'additionalProperties', 'additionalItems', 'patternProperties',
  'propertyNames', 'unevaluatedProperties', 'unevaluatedItems', 'enum', 'const', 'default', 'description', 'title',
  'examples', 'format', 'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf', 'minLength',
  'maxLength', 'pattern', 'minItems', 'maxItems', 'uniqueItems', 'contains', 'minContains', 'maxContains',
  'minProperties', 'maxProperties', 'dependentRequired', 'dependentSchemas', 'dependencies', 'allOf', 'anyOf', 'oneOf',
  'not', 'if', 'then', 'else', 'nullable', 'deprecated', 'readOnly', 'writeOnly', 'contentEncoding',
  'contentMediaType', 'contentSchema', 'accountFields', 'ambiguous', 'fingerprint', 'name',
]);
const SCHEMA_TYPES = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null']);

/** The screen for what `sent` carried; undefined when it carried no credential. */
export async function credentialScreen(sent: SentCredential): Promise<CredentialScreen | undefined> {
  const forms = await sentCredentialForms(sent);
  if (forms.length === 0) return undefined;
  const textHolds = (text: string): boolean => {
    if (text.length > MAX_READ_CHARS) return true;
    const readings = readingsOf(text, NESTED_ENCODINGS);
    return readings === undefined || readings.some((reading) => forms.some((form) => reading.toLowerCase().includes(form)));
  };
  const typeNames = (value: unknown) => [value].flat().every((name) => typeof name === 'string' && SCHEMA_TYPES.has(name));
  const holds = (value: unknown, schema: boolean, depth = 0): boolean => {
    if (typeof value === 'string') return textHolds(value);
    if (typeof value === 'number' || typeof value === 'bigint') return textHolds(String(value));
    if (typeof value !== 'object' || value === null) return false;
    if (depth >= MAX_DEPTH) return true;
    return Array.isArray(value)
      ? value.some((item) => holds(item, schema, depth + 1))
      : Object.entries(value).some(([key, item]) =>
          (!(schema && SCHEMA_KEYWORDS.has(key)) && textHolds(key)) ||
          (!(schema && key === 'type' && typeNames(item)) && holds(item, schema, depth + 1)));
  };
  return { holds: (value) => holds(value, false), schemaHolds: (value) => holds(value, true) };
}

/** `text` as written and as each decoding of it reads; undefined when escapes are left after the last round. */
function readingsOf(text: string, nested: number): string[] | undefined {
  const readings = new Set([text, text.replace(/\\u([0-9a-fA-F]{4})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16))).replace(/\\(.)/g, '$1')]);
  for (const start of [text, text.replaceAll('+', ' ')]) {
    let decoded = start;
    readings.add(start);
    for (let round = 0; round < PERCENT_ROUNDS && /%[0-9a-fA-F]{2}/.test(decoded); round += 1) {
      decoded = decoded.replace(/(?:%[0-9a-fA-F]{2})+/g, (run) =>
        textOf(Uint8Array.from(run.slice(1).split('%'), (hex) => parseInt(hex, 16))));
      readings.add(decoded);
    }
    if (/%[0-9a-fA-F]{2}/.test(decoded)) return undefined;
  }
  if (nested === 0) return [...readings];
  for (const reading of [...readings]) {
    for (const inner of encodedRuns(reading)) {
      const within = readingsOf(inner, nested - 1);
      if (within === undefined) return undefined;
      for (const one of within) readings.add(one);
    }
  }
  return [...readings];
}

/** What each long base64, base64url or hex run in `text` decodes to, from every alignment it can start at. */
function encodedRuns(text: string): string[] {
  const decoded: string[] = [];
  for (const [run] of text.matchAll(/[A-Za-z0-9+/_-]{8,}/g)) {
    const plain = run.replaceAll('-', '+').replaceAll('_', '/');
    for (let offset = 0; offset < 4 && plain.length - offset >= MIN_TOKEN_CHARS; offset += 1) {
      const cut = plain.slice(offset);
      try {
        const binary = atob(cut.slice(0, cut.length - (cut.length % 4 === 1 ? 1 : 0)));
        decoded.push(binary, textOf(Uint8Array.from(binary, (char) => char.charCodeAt(0))));
      } catch {
        // Not base64 from this alignment.
      }
    }
  }
  for (const [run] of text.matchAll(/[0-9a-fA-F]{8,}/g)) {
    for (const cut of [run, run.slice(1)]) {
      decoded.push(textOf(Uint8Array.from(cut.match(/../g) ?? [], (hex) => parseInt(hex, 16))));
    }
  }
  return decoded;
}

function textOf(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}

/**
 * A tool with only the fields that hold nothing of the credential, or
 * nothing for a tool whose name or input schema does, since neither can be
 * stored in part. Every field is read, so one a later version adds is too.
 */
export function toolWithoutCredential<Tool extends { name: string; inputSchema?: unknown }>(
  tool: Tool,
  screen: CredentialScreen | undefined,
): Tool | undefined {
  if (!screen) return tool;
  if (screen.holds(tool.name) || screen.schemaHolds(tool.inputSchema)) return undefined;
  return Object.fromEntries(Object.entries(tool).filter(([field, value]) => field === 'inputSchema' || !screen.holds(value))) as Tool;
}

/** A listing whose every tool and match is toolWithoutCredential's. */
export async function listingWithoutCredential(listing: McpDiscoveryResult, sent: SentCredential): Promise<McpDiscoveryResult> {
  const screen = await credentialScreen(sent);
  if (!screen) return listing;
  const tools = listing.tools.flatMap((tool) => toolWithoutCredential(tool, screen) ?? []);
  const withheld = (listing.withheld ?? 0) + listing.tools.length - tools.length;
  return {
    ...listing,
    tools,
    total: listing.total - (listing.tools.length - tools.length),
    ...(withheld > 0 ? { withheld } : {}),
    ...(listing.matches ? { matches: listing.matches.flatMap((match) => toolWithoutCredential(match, screen) ?? []) } : {}),
  };
}

/** An account's labels without any that holds the credential; undefined when none is left. */
export async function identityWithoutCredential(
  identity: McpConnectionIdentity | undefined,
  sent: SentCredential,
): Promise<McpConnectionIdentity | undefined> {
  if (!identity) return undefined;
  const screen = await credentialScreen(sent);
  const kept = Object.fromEntries(Object.entries(identity).filter(([, label]) => !screen?.holds(label)));
  return Object.keys(kept).length > 0 ? kept : undefined;
}

/** `value` without any string, number or key that holds the credential, for a payload read field by field afterwards. */
export function withoutCredential(value: unknown, screen: CredentialScreen | undefined): unknown {
  if (!screen || typeof value === 'boolean' || value === null || value === undefined) return value;
  if (typeof value !== 'object') return screen.holds(value) ? undefined : value;
  if (screen.holds(value) === false) return value;
  return Array.isArray(value)
    ? value.map((item) => withoutCredential(item, screen))
    : Object.fromEntries(Object.entries(value).flatMap(([key, item]) =>
        screen.holds(key) ? [] : [[key, withoutCredential(item, screen)]]));
}
