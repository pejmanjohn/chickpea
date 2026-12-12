import {
  createMcpConnection,
  type McpConnection,
  type McpConnectionDefinition,
  type ToolDefinition,
} from '@flue/runtime';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';

import {
  McpBlockedUrlError,
  mcpHttpAnswer,
  noteMcpDiscoveryEvidence,
  readMcpHttpAnswer,
  type McpDiscoveryEvidence,
  type McpHttpAnswer,
} from './mcp-errors.ts';
import type { KeyQueryParam } from '../connections/key-sending.ts';
import type { CredentialScreen } from '../connections/reflected-credential.ts';
import { secretForms } from '../connections/response.ts';
import { MAX_MCP_TOOL_MATCHES, MAX_MCP_TOOLS } from './mcp-limits.ts';
import { mcpClientSdk } from './mcp-sdk.ts';
import {
  META_ADS_ACCOUNT_HELPER,
  META_ADS_FIELD_HELPER,
  isMetaAdsMcpConnection,
  isMetaAdsHelperTool,
  isMetaAdsWriteTool,
  isReviewedMetaAdsTool,
  metaAdsSendableArgumentNames,
  metaAdsWriteSchemaContract,
} from './meta-ads-policy.ts';
import {
  createMcpGuardedFetch,
  validateMcpUrl,
  withoutStandaloneMcpStream,
  type McpGuardedFetchOptions,
} from './mcp-url.ts';
import type {
  McpConnectionToolInfo,
  McpToolInputSchemaProjection,
} from './types.ts';

/**
 * Shared connect + discover routine for MCP connections. Reused by the admin
 * test-connection route and the turn-time resolver so the SSRF guard, connect
 * deadline, prefix stripping, and truncation live in exactly one place.
 *
 * Both entry points run the SSRF guard first (turn-time re-check) and throw a
 * classifiable `McpBlockedUrlError` on reject. Flue's `timeoutMs` bounds MCP
 * *requests*, not the initial connect, so we wrap `connect(...)` in our own
 * `Promise.race` deadline; the `timeoutMs` we pass through only bounds tool
 * calls. Raw errors from `connect` propagate unchanged — callers classify them
 * via `classifyMcpError`/`safeMcpFailureText`.
 */

const DEFAULT_CONNECT_TIMEOUT_MS = 8_000;
const DEFAULT_CALL_TIMEOUT_MS = 30_000;
export { MAX_MCP_TOOLS };
const MAX_META_DISCOVERY_RAW_TOOLS = 1_024;
/** Meta Ads' page bound, which also bounds a generic listing that pages on to find named tools. */
const MAX_DISCOVERY_PAGES = 20;
const MAX_META_DISCOVERY_TIMEOUT_MS = 30_000;
/** How long a generic listing pages on past MAX_MCP_TOOLS, in all, to find named tools or search them. */
const EXTRA_PAGES_DEADLINE_MS = 10_000;
const NAME_MAX = 120;
const DESCRIPTION_MAX = 400;
const TOOL_NAME_PREFIX = /^mcp__[^_]+(?:_[^_]+)*__/;
const MAX_SCHEMA_DEPTH = 16;
const MAX_SCHEMA_NODES = 4_096;
const MAX_SCHEMA_KEYS = 256;
const MAX_SCHEMA_ARRAY = 256;
const MAX_SCHEMA_STRING = 4_096;
const MAX_PROJECTED_PROPERTIES = MAX_SCHEMA_KEYS;
const MAX_PROPERTY_NAME = 120;

export interface McpDiscoveryResult {
  tools: McpConnectionToolInfo[];
  /**
   * The usable tools (an accepted name, no required task support) in the
   * pages discovery fetched, kept or not. Discovery fetches no page to count.
   */
  total: number;
  /** A page cursor remained when discovery stopped, so the server has at least `total`. */
  more?: true;
  /** With `toolSearch`: the usable tools it matched in the pages read, at most MAX_MCP_TOOL_MATCHES. */
  matches?: McpToolMatch[];
  /** The tools left out because they held the credential the listing was asked with (reflected-credential.ts). */
  withheld?: number;
}

/** A tool a search matched, with the hints its server listed; nothing about it is stored. */
export interface McpToolMatch {
  name: string;
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
}

export interface McpConnectInput {
  /** Used as the Flue server name, which becomes the `mcp__<id>__` tool prefix. */
  id: string;
  url: string;
  transport: 'streamable-http' | 'sse';
  headers: Record<string, string>;
  /** Query parameters a key goes in, set on each request as it leaves. */
  query?: readonly KeyQueryParam[];
  /** For a server whose URL is its secret: where each request for `url` goes as it leaves. */
  serverUrl?: string;
  /** Deadline around the initial connect (Flue's timeoutMs does not bound it). */
  connectTimeoutMs?: number;
  /** Per-request timeout passed to `createMcpConnection` (bounds tool calls). */
  callTimeoutMs?: number;
  /** Live authorization fence run before every transport request. */
  authorizeRequest?: () => Promise<void>;
  /** The tools the connection grants, which a listing keeps wherever they appear in the pages it reads. */
  grantedTools?: readonly string[];
  /**
   * Tools a grant names, kept like granted ones. A generic listing pages on
   * past MAX_MCP_TOOLS until it has read them all, within MAX_DISCOVERY_PAGES
   * and EXTRA_PAGES_DEADLINE_MS; a cursor left at a bound sets `more`.
   */
  findTools?: readonly string[];
  /**
   * Words matched, here and nowhere else, against each usable tool's name and
   * title. A generic listing pages on within the same bounds. Never sent.
   */
  toolSearch?: string;
  /** Test seam for EXTRA_PAGES_DEADLINE_MS. */
  extraPagesDeadlineMs?: number;
}

export type McpConnector = (
  name: string,
  definition: Omit<McpConnectionDefinition, 'name'>,
) => Promise<McpConnection>;
export type McpServerConnection = McpConnection;
export type McpServerOptions = Omit<McpConnectionDefinition, 'name'>;

const connectWithFlueV2: McpConnector = (name, definition) =>
  createMcpConnection({ name, ...definition });

/**
 * Connect + list tools + close. Generic servers retain the tools
 * `mapMcpListing` keeps: every granted tool in the pages read, then the
 * others up to `MAX_MCP_TOOLS`. Discovery stops paging once it has read that
 * many usable tools, unless `findTools` names one it hasn't read or
 * `toolSearch` is set: then it pages on within MAX_DISCOVERY_PAGES and
 * EXTRA_PAGES_DEADLINE_MS. The rest of the page it stops in is counted in
 * `total`, and a cursor left over sets `more`.
 * Meta Ads scans a separately bounded complete catalog and retains only the
 * reviewed reporting tools, including schema-incompatible entries that the UI
 * must explain. Throws classifiable errors; callers map via classify/safeText.
 * The connection is always closed in `finally`.
 */
export async function discoverMcpTools(
  input: McpConnectInput,
  connect?: McpConnector,
  createGuardedFetch: (options: McpGuardedFetchOptions) => typeof fetch = createMcpGuardedFetch,
): Promise<McpDiscoveryResult> {
  // Discovery needs the protocol metadata that Flue's executable tool adapter
  // intentionally omits. Keep invocation on Flue, but discover with the SDK.
  if (!connect) return discoverProtocolTools(input, createGuardedFetch);
  const reflected = await import('../connections/reflected-credential.ts');
  const connection = await connectMcp(input, connect);
  try {
    return mapTools(input, connection.tools, isMetaAdsMcpConnection({ url: input.url }), await reflected.credentialScreen(input), reflected.toolWithoutCredential);
  } finally {
    await connection.close().catch(() => undefined);
  }
}

async function discoverProtocolTools(
  input: McpConnectInput,
  createGuardedFetch: (options: McpGuardedFetchOptions) => typeof fetch,
): Promise<McpDiscoveryResult> {
  const validated = validateMcpUrl(input.url);
  if (!validated.ok) throw new McpBlockedUrlError(validated.reason);
  const sdk = await mcpClientSdk.load();
  const controller = new AbortController();
  const guardedFetch = await withKeyPlacementOf(input, validated.url, createGuardedFetch({
    allowedOrigin: new URL(validated.url).origin,
    signal: controller.signal,
    ...(input.authorizeRequest ? { authorizeRequest: input.authorizeRequest } : {}),
  }));
  // The SDK's errors keep the status but drop the headers and the JSON-RPC code that say why.
  let stage: McpDiscoveryEvidence['stage'] = 'connect';
  let failedAnswer: McpHttpAnswer | undefined;
  // A challenge that echoes a key, in a header, the query or the URL, is never kept.
  const sent = {
    ...input.headers,
    ...Object.fromEntries([
      ...(input.query ?? []).flatMap(({ value }) => secretForms(value)),
      ...input.serverUrl ? (await import('../connections/server-url.ts')).serverUrlSecrets(input.serverUrl, validated.url) : [],
    ].map((form, index) => [`q${index}`, form])),
  };
  const fetch: typeof globalThis.fetch = async (request, init) => {
    const response = await guardedFetch(request, init);
    if (!response.ok) {
      // The headers first, so a body that stalls still leaves them.
      failedAnswer = mcpHttpAnswer(response, sent);
      failedAnswer = await readMcpHttpAnswer(response, sent);
    }
    return response;
  };
  const requestInit = { headers: input.headers };
  const transport = input.transport === 'sse'
    ? new sdk.SSEClientTransport(new URL(validated.url), { requestInit, fetch })
    : new sdk.StreamableHTTPClientTransport(new URL(validated.url), { requestInit, fetch: withoutStandaloneMcpStream(fetch) });
  // Tool output schemas are compiled during listTools. Use the SDK's
  // interpreter so discovery also works where dynamic code is prohibited.
  const client = new sdk.Client({ name: 'chickpea', version: '1' }, {
    jsonSchemaValidator: new sdk.CfWorkerJsonSchemaValidator(),
  });
  try {
    await raceDeadline(
      // SDK entrypoints disagree only on the optional sessionId property.
      client.connect(transport as Parameters<Client['connect']>[0]),
      input.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS,
      (error) => controller.abort(error),
    );
    stage = 'list';
    // Each tool is read against the credential as the server sent it, before anything is counted, matched or shortened.
    const { credentialScreen, toolWithoutCredential } = await import('../connections/reflected-credential.ts');
    const screen = await credentialScreen({ ...input, url: validated.url });
    const listed: ListedMcpTool[] = [];
    const cursors = new Set<string>();
    const metaAds = isMetaAdsMcpConnection({ url: validated.url });
    const keep = new Set([...input.grantedTools ?? [], ...input.findTools ?? []]);
    const unread = new Set(input.findTools ?? []);
    const words = input.toolSearch === undefined ? undefined : searchWords(input.toolSearch);
    const matches: McpToolMatch[] = [];
    const timeout = input.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
    let extraUntil: number | undefined;
    let usable = 0;
    let rawToolCount = 0;
    let omitted = 0;
    let withheld = 0;
    let pageCount = 0;
    let cursor: string | undefined;
    // Past MAX_MCP_TOOLS a generic listing reads on only for a named tool it lacks, or a search.
    const pagesOn = () => (unread.size > 0 || words !== undefined) && pageCount < MAX_DISCOVERY_PAGES;
    const listTools = async (): Promise<void> => {
      do {
        const listPage = () => client.listTools(cursor ? { cursor } : {}, { timeout });
        let page: Awaited<ReturnType<typeof listPage>> | undefined;
        if (!metaAds && usable >= MAX_MCP_TOOLS) {
          extraUntil ??= Date.now() + (input.extraPagesDeadlineMs ?? EXTRA_PAGES_DEADLINE_MS);
          const left = extraUntil - Date.now();
          page = left > 0 ? await beforeDeadline(listPage(), left) : undefined;
          if (!page) break;
        } else {
          page = await listPage();
        }
        pageCount += 1;
        rawToolCount += page.tools.length;
        if (metaAds && rawToolCount > MAX_META_DISCOVERY_RAW_TOOLS) {
          throw new Error('Meta Ads MCP discovery exceeded the raw tool limit.');
        }
        if (!metaAds) omitted += page.tools.filter(({ name }) => name.length > NAME_MAX).length;
        for (const raw of page.tools) {
          const tool = toolWithoutCredential(raw, screen);
          if (!tool) {
            withheld += 1;
            continue;
          }
          // Meta's duplicate check reads every reviewed name; a generic server keeps only the tools it can store.
          if (metaAds) listed.push(tool);
          if (!usableListedTool(tool, metaAds)) continue;
          // A tool past the first MAX_MCP_TOOLS is stored only when granted or named, so nothing else need be held.
          if (!metaAds && (usable < MAX_MCP_TOOLS || keep.has(tool.name))) listed.push(tool);
          usable += 1;
          unread.delete(tool.name);
          if (words && matches.length < MAX_MCP_TOOL_MATCHES && matchesSearch(tool, words)) matches.push(toolMatch(tool));
        }
        cursor = page.nextCursor;
        if (cursor && cursors.has(cursor)) throw new Error('MCP discovery repeated a cursor.');
        if (cursor) cursors.add(cursor);
        if (metaAds && cursor && pageCount >= MAX_DISCOVERY_PAGES) {
          throw new Error('Meta Ads MCP discovery exceeded the page limit.');
        }
      } while (cursor && (metaAds || usable < MAX_MCP_TOOLS || pagesOn()));
    };
    if (metaAds) {
      await raceDeadline(
        listTools(),
        Math.min(input.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS, MAX_META_DISCOVERY_TIMEOUT_MS),
        (error) => controller.abort(error),
        'Meta Ads MCP discovery',
      );
    } else {
      await listTools();
    }
    if (omitted > 0) warnOmittedNames(omitted);
    const mapped = mapMcpListing(listed, { url: validated.url, grantedTools: [...keep] });
    // Meta Ads pages to its end, so only a generic server stops with a cursor left.
    return {
      ...mapped,
      // A generic listing holds only the tools it may store; it counted every usable one.
      ...(metaAds ? {} : { total: usable }),
      ...(cursor ? { more: true as const } : {}),
      ...(words ? { matches } : {}),
      ...(withheld > 0 ? { withheld } : {}),
    };
  } catch (error) {
    noteMcpDiscoveryEvidence(error, { stage, ...(failedAnswer ? { answer: failedAnswer } : {}) });
    throw error;
  } finally {
    controller.abort();
    await client.close().catch(() => undefined);
  }
}

/**
 * Connect and RETURN the live connection — the caller owns closing it.
 */
export async function connectMcp(
  input: McpConnectInput,
  connect: McpConnector = connectWithFlueV2,
  createGuardedFetch: (options: McpGuardedFetchOptions) => typeof fetch = createMcpGuardedFetch,
): Promise<McpConnection> {
  const validated = validateMcpUrl(input.url);
  if (!validated.ok) {
    throw new McpBlockedUrlError(validated.reason);
  }
  const deadlineMs = input.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  const callTimeoutMs = input.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
  const controller = new AbortController();
  let timedOut = false;
  const guardedFetch = await withKeyPlacementOf(input, validated.url, createGuardedFetch({
    allowedOrigin: new URL(validated.url).origin,
    signal: controller.signal,
    ...(input.authorizeRequest ? { authorizeRequest: input.authorizeRequest } : {}),
  }));
  const pending = connect(input.id, {
    url: validated.url,
    transport: input.transport,
    headers: input.headers,
    timeoutMs: callTimeoutMs,
    fetch: guardedFetch,
  });
  // A non-conforming connector may ignore the abort and resolve after our
  // deadline. Reclaim that late connection instead of leaking it indefinitely.
  void pending.then(
    (connection) => {
      if (timedOut) void connection.close().catch(() => undefined);
    },
    () => undefined,
  );
  return raceDeadline(pending, deadlineMs, (timeoutError) => {
    timedOut = true;
    controller.abort(timeoutError);
  });
}

/** The guarded fetch, adding a query key to each request, or sending it to the secret server URL. */
async function withKeyPlacementOf(
  input: Pick<McpConnectInput, 'query' | 'serverUrl' | 'transport'>,
  publicUrl: string,
  guardedFetch: typeof fetch,
): Promise<typeof fetch> {
  if (input.serverUrl) {
    return (await import('../connections/server-url.ts')).fetchWithServerUrl(guardedFetch, {
      publicUrl, serverUrl: input.serverUrl, transport: input.transport, session: {},
    });
  }
  return input.query?.length
    ? (await import('../connections/query-key.ts')).fetchWithQueryKey(guardedFetch, input.query)
    : guardedFetch;
}

/** The answer, or undefined once `ms` passes first; whatever comes after that is dropped. */
async function beforeDeadline<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  promise.catch(() => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), ms);
  });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

function raceDeadline<T>(
  promise: Promise<T>,
  ms: number,
  onTimeout: (timeoutError: Error) => void,
  label = 'connect',
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const timeoutError = new Error(label + ' timeout after ' + ms + 'ms');
      onTimeout(timeoutError);
      reject(timeoutError);
    }, ms);
  });
  return Promise.race([promise, deadline]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

/** A tool as a page of an MCP server's tools/list result gives it. */
export interface ListedMcpTool {
  name: string;
  title?: string | undefined;
  description?: string | undefined;
  inputSchema?: unknown;
  annotations?: {
    title?: string | undefined;
    readOnlyHint?: boolean | undefined;
    destructiveHint?: boolean | undefined;
  } | undefined;
  execution?: { taskSupport?: string | undefined } | undefined;
}

/** A search's words; a tool matches when its name and title hold every one. */
function searchWords(search: string): string[] {
  return search.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
}

function matchesSearch(tool: ListedMcpTool, words: readonly string[]): boolean {
  const text = `${tool.name} ${tool.title ?? tool.annotations?.title ?? ''}`.toLowerCase();
  return words.every((word) => text.includes(word));
}

function toolMatch(tool: ListedMcpTool): McpToolMatch {
  const title = truncate(tool.title ?? tool.annotations?.title, 160);
  const { readOnlyHint, destructiveHint } = tool.annotations ?? {};
  return {
    name: tool.name,
    ...(title ? { title } : {}),
    ...(typeof readOnlyHint === 'boolean' ? { readOnlyHint } : {}),
    ...(typeof destructiveHint === 'boolean' ? { destructiveHint } : {}),
  };
}

/**
 * What a listing writer stores from the tools/list pages it read, in server
 * order: every tool the connection grants, wherever it appears in them, then
 * the others until `MAX_MCP_TOOLS`. `total` counts every usable tool in the
 * pages read. Meta Ads keeps every reviewed tool and refuses a reviewed name
 * listed twice.
 */
export function mapMcpListing(
  listed: readonly ListedMcpTool[],
  options: { url: string; grantedTools?: readonly string[] },
): Omit<McpDiscoveryResult, 'more'> {
  const metaAds = isMetaAdsMcpConnection({ url: options.url });
  if (metaAds) refuseDuplicateReviewedTools(listed.map(({ name }) => name));
  const usable = listed.filter((tool) => usableListedTool(tool, metaAds));
  const omitted = listed.filter(({ name }) => name.length > NAME_MAX).length;
  if (omitted > 0) warnOmittedNames(omitted);
  const kept = metaAds ? usable : keptGrantedFirst(usable, options.grantedTools);
  return {
    tools: kept.map((tool) => {
      const description = truncate(tool.description, DESCRIPTION_MAX);
      const title = truncate(tool.title ?? tool.annotations?.title, 160);
      return {
        name: tool.name,
        ...(title ? { title } : {}),
        ...(description ? { description } : {}),
        ...(typeof tool.annotations?.readOnlyHint === 'boolean'
          ? { readOnlyHint: tool.annotations.readOnlyHint } : {}),
        inputSchema: projectMcpToolInputSchema(tool.inputSchema, metaAds ? tool.name : undefined),
      };
    }),
    total: usable.length,
  };
}

function warnOmittedNames(count: number): void {
  console.warn(`MCP discovery omitted ${count} tool(s) whose identifier exceeds the supported length.`);
}

/** A tool a listing can store: a reviewed one for Meta Ads, callable without tasks, with a name Chickpea accepts. */
function usableListedTool(tool: ListedMcpTool, metaAds: boolean): boolean {
  return (!metaAds || isReviewedMetaAdsTool(tool.name)) &&
    tool.execution?.taskSupport !== 'required' && tool.name.length <= NAME_MAX;
}

/** Every granted tool, then the others in server order until `MAX_MCP_TOOLS`. */
function keptGrantedFirst<Tool extends { name: string }>(usable: readonly Tool[], grantedTools: readonly string[] = []): Tool[] {
  const granted = new Set(grantedTools);
  let room = MAX_MCP_TOOLS - usable.filter(({ name }) => granted.has(name)).length;
  return usable.filter(({ name }) => granted.has(name) || room-- > 0);
}

function refuseDuplicateReviewedTools(names: readonly string[]): void {
  const reviewed = new Set<string>();
  for (const name of names) {
    if (!isReviewedMetaAdsTool(name)) continue;
    if (reviewed.has(name)) throw new Error(`Meta Ads MCP discovery returned duplicate reviewed tool ${name}.`);
    reviewed.add(name);
  }
}

/** A connector's adapted tools, which it read to the end: a search matches names only, since Flue keeps no title. */
function mapTools(
  input: McpConnectInput,
  tools: ToolDefinition[],
  metaAds: boolean,
  screen: CredentialScreen | undefined,
  toolWithoutCredential: typeof import('../connections/reflected-credential.ts').toolWithoutCredential,
): McpDiscoveryResult {
  const { id } = input;
  if (metaAds && tools.length > MAX_META_DISCOVERY_RAW_TOOLS) {
    throw new Error('Meta Ads MCP discovery exceeded the raw tool limit.');
  }
  const named = tools.flatMap((raw) => {
    const tool = toolWithoutCredential({ name: stripPrefix(id, raw.name), description: raw.description }, screen);
    return tool ? [{ name: tool.name, raw: { ...raw, description: tool.description ?? '' } }] : [];
  });
  if (metaAds) refuseDuplicateReviewedTools(named.map(({ name }) => name));
  const usable = named.filter(({ name }) => usableListedTool({ name }, metaAds));
  const kept = metaAds ? usable : keptGrantedFirst(usable, [...input.grantedTools ?? [], ...input.findTools ?? []]);
  const words = input.toolSearch === undefined ? undefined : searchWords(input.toolSearch);
  return {
    tools: kept.map(({ raw }) => toDiscovered(id, raw)),
    total: usable.length,
    ...(words ? {
      matches: usable.filter(({ name }) => matchesSearch({ name }, words)).slice(0, MAX_MCP_TOOL_MATCHES).map(({ name }) => ({ name })),
    } : {}),
  };
}

function toDiscovered(id: string, raw: ToolDefinition): McpConnectionToolInfo {
  const name = stripPrefix(id, raw.name);
  // Flue's adapter folds any MCP tool title into the description string, so the
  // adapted ToolDefinition never exposes a title field — we surface description
  // only. The stored McpDiscoveredTool keeps an optional `title` for schema
  // symmetry, populated if a future runtime ever surfaces one directly.
  const description = truncate(raw.description, DESCRIPTION_MAX);
  return {
    name,
    ...(description ? { description } : {}),
  };
}

/**
 * Keep only the authenticated schema evidence needed to prove an exact Meta
 * ad-account argument. The full schema is hashed, not persisted. Unsupported
 * root composition, alternate account selectors, optional account fields, and
 * unbounded schemas remain discoverable but cannot become account-scoped tools.
 *
 * A reviewed Meta tool is also ambiguous when its schema requires an argument
 * outside its sendable list: no call could satisfy both Meta and the key check.
 * A reviewed read or helper ignores any other optional argument unless it
 * names an account, because the model never sees it and a call never sends it.
 * A write keeps checking every argument against its schema contract.
 */
export function projectMcpToolInputSchema(
  inputSchema: unknown,
  metaAdsToolName?: string,
): McpToolInputSchemaProjection {
  const bounded = boundedCanonicalSchema(inputSchema);
  const accountFields: McpToolInputSchemaProjection['accountFields'] = [];
  let propertyNames: string[] = [];
  let ambiguous = bounded.truncated;
  const metaAds = metaAdsToolName !== undefined && isReviewedMetaAdsTool(metaAdsToolName) ? metaAdsToolName : undefined;
  const metaAdsHelper = metaAds !== undefined && isMetaAdsHelperTool(metaAds);
  const metaAdsWrite = metaAds !== undefined && isMetaAdsWriteTool(metaAds);
  const sendable = metaAds ? metaAdsSendableArgumentNames(metaAds) : [];
  const helperEmptyProperties = metaAdsHelper && isRecord(inputSchema) && inputSchema.properties === undefined;
  if (!isRecord(inputSchema) || inputSchema.type !== 'object' ||
      (!isRecord(inputSchema.properties) && !helperEmptyProperties)) {
    ambiguous = true;
  } else {
    const properties = isRecord(inputSchema.properties) ? inputSchema.properties : {};
    const names = Object.keys(properties);
    propertyNames = names.filter((name) => name.length <= MAX_PROPERTY_NAME)
      .sort().slice(0, MAX_PROJECTED_PROPERTIES);
    if (names.length > MAX_PROJECTED_PROPERTIES || propertyNames.length !== names.length) ambiguous = true;
    if (['$ref', 'oneOf', 'anyOf', 'allOf'].some((key) => key in inputSchema)) ambiguous = true;
    const required = Array.isArray(inputSchema.required) && inputSchema.required.every((value) => typeof value === 'string')
      ? new Set(inputSchema.required as string[])
      : new Set<string>();
    if (inputSchema.required !== undefined &&
        (!Array.isArray(inputSchema.required) || !inputSchema.required.every((value) => typeof value === 'string'))) {
      ambiguous = true;
    }
    for (const [name, definition] of Object.entries(properties)) {
      if (metaAdsHelper) {
        const shape = metaAdsHelperPropertyShape(metaAds!, name);
        if (shape) {
          if (!shape(definition) || containsNestedAccountSelector(definition)) ambiguous = true;
        } else if (looksLikeAlternateAccountSelector(name) || containsNestedExactAccountSelector(definition)) {
          // Another optional argument is never shown to the model or sent, so
          // only an account in it matters.
          ambiguous = true;
        }
        continue;
      }
      if (metaAdsWrite) {
        if (name === 'ad_account_id' || name === 'account_id') {
          const isRequired = required.has(name);
          if (!simpleString(definition)) ambiguous = true;
          accountFields.push({ name, type: 'string', required: isRequired });
          if (!isRequired) ambiguous = true;
        } else if (!supportedMetaAdsWriteProperty(
          metaAds!, name, definition, required.has(name),
        )) {
          ambiguous = true;
        }
        continue;
      }
      if (name !== 'ad_account_id' && name !== 'account_id') {
        if (!metaAds) {
          if (looksLikeAlternateTargetSelector(name) || containsNestedAccountSelector(definition)) ambiguous = true;
        } else if (sendable.includes(name)) {
          // A sendable argument reaches Meta, so it can't carry another target.
          if (name === 'client_conversation_id' && !simpleStringOrNullableString(definition)) ambiguous = true;
          if (containsNestedAccountSelector(definition)) ambiguous = true;
        } else if (looksLikeAlternateAccountSelector(name) || containsNestedExactAccountSelector(definition)) {
          ambiguous = true;
        }
        continue;
      }
      if (!isRecord(definition) || definition.type !== 'string' ||
          ['$ref', 'oneOf', 'anyOf', 'allOf'].some((key) => key in definition)) {
        ambiguous = true;
        continue;
      }
      const isRequired = required.has(name);
      accountFields.push({ name, type: 'string', required: isRequired });
      if (!isRequired) ambiguous = true;
    }
    if (metaAds && [...required].some((name) => !sendable.includes(name) || !Object.hasOwn(properties, name))) {
      ambiguous = true;
    }
  }
  if (metaAdsHelper) {
    if (accountFields.length !== 0) ambiguous = true;
  } else if (metaAdsWrite) {
    const contract = metaAdsWriteSchemaContract(metaAds!);
    if (!contract || accountFields.length !== (contract.accountScoped ? 1 : 0) ||
        contract.ownershipFields.some((field) => !propertyNames.includes(field)) ||
        (contract.entityType && !propertyNames.includes('entity_type'))) ambiguous = true;
  } else if (accountFields.length !== 1) {
    ambiguous = true;
  }
  return {
    accountFields,
    propertyNames,
    ambiguous,
    fingerprint: bytesToHex(sha256(new TextEncoder().encode(bounded.value))),
  };
}

function supportedMetaAdsWriteProperty(
  tool: string,
  name: string,
  definition: unknown,
  required: boolean,
): boolean {
  const contract = metaAdsWriteSchemaContract(tool);
  if (!contract) return false;
  if (name === 'advertiser_request') return simpleString(definition);
  if (name === 'client_conversation_id') return simpleStringOrNullableString(definition);
  if (contract.ownershipFields.includes(name)) {
    return tool === 'ads_activate_entity'
      ? runtimeCheckedStringOrNullableString(definition)
      : required && simpleString(definition);
  }
  if (name === 'entity_type') {
    return contract.entityType && (tool === 'ads_activate_entity'
      ? runtimeCheckedStringOrNullableString(definition)
      : required && simpleString(definition));
  }
  if (contract.blockedRuntimeFields.includes(name) || contract.publishSelectorFields?.includes(name)) {
    // A blocked optional route can be omitted safely only when the provider
    // declares no active default that would restore it after key filtering.
    return !required && safelyOmittedMetaAdsWriteProperty(definition);
  }
  if (contract.referenceFields.includes(name)) {
    return required ? simpleString(definition) : simpleStringOrNullableString(definition);
  }
  if (name === 'account' || name === 'ad_account' || looksLikeAlternateTargetSelector(name)) return false;
  // Other tool-specific payload fields may be strings, arrays, or nested JSON.
  // They cannot establish account or ownership proof and remain covered by the
  // full-schema fingerprint and the runtime top-level key allowlist.
  return contract.nestedPayloadFields.includes(name)
    ? !containsNestedExactAccountSelector(definition)
    : !containsNestedAccountSelector(definition);
}

function safelyOmittedMetaAdsWriteProperty(definition: unknown): boolean {
  if (!isRecord(definition) || !('default' in definition)) return isRecord(definition);
  return definition.default === null ||
    (Array.isArray(definition.default) && definition.default.length === 0);
}

/** The reviewed shape of a helper property, or undefined for one the contract doesn't name. */
function metaAdsHelperPropertyShape(tool: string, name: string): ((definition: unknown) => boolean) | undefined {
  if (name === 'advertiser_request') return simpleString;
  if (name === 'client_conversation_id') return simpleStringOrNullableString;
  if (tool === META_ADS_ACCOUNT_HELPER && name === 'cursor') return simpleStringOrNullableString;
  if (tool === META_ADS_ACCOUNT_HELPER && name === 'limit') return simpleNumberSchema;
  if (tool === META_ADS_FIELD_HELPER && name === 'field_names') return simpleStringArray;
  return undefined;
}

function simpleStringArray(value: unknown): boolean {
  if (!isRecord(value) || value.type !== 'array' ||
      ['$ref', 'oneOf', 'anyOf', 'allOf'].some((key) => key in value) ||
      !isRecord(value.items)) return false;
  const items = value.items;
  return items.type === 'string' &&
    !['$ref', 'oneOf', 'anyOf', 'allOf'].some((key) => key in items);
}

function simpleString(value: unknown): boolean {
  return isRecord(value) && value.type === 'string' &&
    !['$ref', 'oneOf', 'anyOf', 'allOf'].some((key) => key in value);
}

function simpleNumberSchema(value: unknown): boolean {
  if (!isRecord(value) || ['$ref', 'oneOf', 'anyOf', 'allOf'].some((key) => key in value)) return false;
  return value.type === 'integer' || value.type === 'number';
}

function simpleStringOrNullableString(value: unknown): boolean {
  if (!isRecord(value) || '$ref' in value || 'allOf' in value) return false;
  const unionKeys = ['oneOf', 'anyOf'].filter((key) => key in value);
  if (unionKeys.length === 0) {
    if (value.type === 'string') return true;
    return Array.isArray(value.type) && value.type.length === 2 &&
      new Set(value.type).size === 2 && value.type.includes('string') && value.type.includes('null');
  }
  if (unionKeys.length !== 1 || value.type !== undefined) return false;
  const branches = value[unionKeys[0]!];
  if (!Array.isArray(branches) || branches.length !== 2) return false;
  const types = branches.map((branch) => isRecord(branch) && Object.keys(branch).length === 1
    ? branch.type
    : undefined);
  return new Set(types).size === 2 && types.includes('string') && types.includes('null');
}

function runtimeCheckedStringOrNullableString(value: unknown): boolean {
  if (simpleStringOrNullableString(value)) return true;
  if (!isRecord(value) || '$ref' in value || 'allOf' in value || value.type !== undefined) return false;
  const unionKeys = ['oneOf', 'anyOf'].filter((key) => key in value);
  if (unionKeys.length !== 1) return false;
  const branches = value[unionKeys[0]!];
  if (!Array.isArray(branches) || branches.length !== 2) return false;
  return branches.some(simpleString) && branches.some((branch) =>
    isRecord(branch) && branch.type === 'null' &&
    !['$ref', 'oneOf', 'anyOf', 'allOf'].some((key) => key in branch));
}

function looksLikeAlternateAccountSelector(name: string): boolean {
  return /account/i.test(name);
}

function looksLikeAlternateTargetSelector(name: string): boolean {
  return looksLikeAlternateAccountSelector(name) || /(?:^|_)ids?$/i.test(name);
}

function containsNestedAccountSelector(value: unknown, depth = 0): boolean {
  if (depth > MAX_SCHEMA_DEPTH) return false;
  if (Array.isArray(value)) return value.some((entry) => containsNestedAccountSelector(entry, depth + 1));
  if (!isRecord(value)) return false;
  const properties = isRecord(value.properties) ? value.properties : undefined;
  if (properties && Object.entries(properties).some(([name, definition]) =>
    name === 'ad_account_id' || name === 'account_id' || looksLikeAlternateTargetSelector(name) ||
      containsNestedAccountSelector(definition, depth + 1))) return true;
  if (containsNestedAccountSelector(value.items, depth + 1) ||
      containsNestedAccountSelector(value.additionalProperties, depth + 1) ||
      containsNestedAccountSelector(value.unevaluatedProperties, depth + 1)) return true;
  return ['oneOf', 'anyOf', 'allOf', 'prefixItems'].some((key) => Array.isArray(value[key]) &&
    (value[key] as unknown[]).some((entry) => containsNestedAccountSelector(entry, depth + 1)));
}

function containsNestedExactAccountSelector(value: unknown, depth = 0): boolean {
  if (depth > MAX_SCHEMA_DEPTH) return false;
  if (Array.isArray(value)) return value.some((entry) => containsNestedExactAccountSelector(entry, depth + 1));
  if (!isRecord(value)) return false;
  const properties = isRecord(value.properties) ? value.properties : undefined;
  if (properties && Object.entries(properties).some(([name, definition]) =>
    looksLikeAlternateAccountSelector(name) || containsNestedExactAccountSelector(definition, depth + 1))) return true;
  if (containsNestedExactAccountSelector(value.items, depth + 1) ||
      containsNestedExactAccountSelector(value.additionalProperties, depth + 1) ||
      containsNestedExactAccountSelector(value.unevaluatedProperties, depth + 1)) return true;
  return ['oneOf', 'anyOf', 'allOf', 'prefixItems'].some((key) => Array.isArray(value[key]) &&
    (value[key] as unknown[]).some((entry) => containsNestedExactAccountSelector(entry, depth + 1)));
}

function boundedCanonicalSchema(value: unknown): { value: string; truncated: boolean } {
  const state = { nodes: 0, truncated: false };
  const visit = (current: unknown, depth: number): unknown => {
    state.nodes += 1;
    if (state.nodes > MAX_SCHEMA_NODES || depth > MAX_SCHEMA_DEPTH) {
      state.truncated = true;
      return '[schema-limit]';
    }
    if (current === null || typeof current === 'boolean' || typeof current === 'number') return current;
    if (typeof current === 'string') {
      if (current.length <= MAX_SCHEMA_STRING) return current;
      // Hash the complete string so long schema annotations remain bounded
      // without making an otherwise exact input contract ambiguous. Every
      // ordinary object key below is namespaced with `value:` or `sha256:`, so
      // this unnamespaced marker cannot collide with any transformed schema
      // object, string, or array.
      return {
        '$schema-string-sha256': bytesToHex(sha256(new TextEncoder().encode(JSON.stringify(current)))),
        length: current.length,
      };
    }
    if (Array.isArray(current)) {
      if (current.length > MAX_SCHEMA_ARRAY) state.truncated = true;
      return current.slice(0, MAX_SCHEMA_ARRAY).map((entry) => visit(entry, depth + 1));
    }
    if (!isRecord(current)) {
      state.truncated = true;
      return `[unsupported:${typeof current}]`;
    }
    const keys = Object.keys(current).sort();
    if (keys.length > MAX_SCHEMA_KEYS) state.truncated = true;
    return Object.fromEntries(keys.slice(0, MAX_SCHEMA_KEYS).map((key) => {
      const boundedKey = key.length <= MAX_PROPERTY_NAME
        ? `value:${key}`
        : `sha256:${bytesToHex(sha256(new TextEncoder().encode(key)))}`;
      return [boundedKey, visit(current[key], depth + 1)];
    }));
  };
  return { value: JSON.stringify(visit(value, 0)), truncated: state.truncated };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Flue names adapted tools `mcp__<server>__<tool>`. Strip that prefix for the
 * stored/displayed name so the profile allowlist matches the bare tool name.
 * Falls back to a generic strip if the id-specific prefix does not match.
 */
function stripPrefix(id: string, name: string): string {
  const specific = 'mcp__' + id + '__';
  if (name.startsWith(specific)) {
    return name.slice(specific.length);
  }
  return name.replace(TOOL_NAME_PREFIX, '');
}

/** Collapse whitespace runs to single spaces, trim, and slice to `max`. */
function truncate(value: string | undefined, max: number): string | undefined {
  if (value === undefined) return undefined;
  const collapsed = value.replace(/\s+/g, ' ').trim();
  if (collapsed === '') return undefined;
  return collapsed.length > max ? collapsed.slice(0, max) : collapsed;
}
