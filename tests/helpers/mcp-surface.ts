import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import type { McpAuthenticatedPrincipal } from '../../src/auth/mcp-oauth-routes.ts';
import { DISCOVERY_GUIDE_URI } from '../../src/management/agent-authoring/index.ts';
import { workspaceManagementMcpFetch } from '../../src/management/mcp.ts';
import { createManagementAdapterFixture } from './management-adapter-fixture.ts';
import { jsonRequest } from './mcp-card-host.ts';

/**
 * What one MCP client gets from the management server, through the fetch
 * handler the Worker serves, before it does anything but read: the server's
 * own description (`initialize`, or `server/discover` on 2026-07-28),
 * `tools/list`, `resources/list`, `resources/templates/list`, `prompts/list`,
 * each listed card as `resources/read` returns it (its HTML as a sha-256),
 * `get_guide` with no topic and with each topic it lists, and the discovery
 * guide resource. OpenAI's review scan keeps the listings and the server's
 * instructions; the guide is the text that tells a model which tools to call.
 */
export interface McpSurfaceSnapshot {
  server: unknown;
  tools: unknown;
  resources: unknown;
  resourceTemplates: unknown;
  prompts: unknown;
  cards: unknown;
  guide: Record<string, unknown>;
  discoveryGuide: unknown;
}

const CARD_EXTENSION = { extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] } } };
const CHATGPT = 'https://chatgpt.com/oauth/client.json';
const CODEX = 'https://chatgpt.com/oauth/codex/client.json';
const CLAUDE_AI = 'https://claude.ai/oauth/mcp-oauth-client-metadata';
const CLAUDE_CODE = 'https://claude.ai/oauth/claude-code-client-metadata';
const UNKNOWN = 'client_registered_dynamically';

/**
 * A client by what changes what the server serves it: its OAuth client ID,
 * its protocol revision, and how it says it draws cards. The server takes
 * a client for a card host by a known card client ID (ChatGPT, claude.ai),
 * by capabilities its `initialize` declared, which name a session it then
 * sends, by a `chickpea-cards-` session header alone, or by a 2026-07-28
 * request that declares them.
 */
export interface SurfaceClient {
  clientId: string;
  protocol: '2025-06-18' | '2025-11-25' | '2026-07-28';
  declares: 'nothing' | 'at initialize' | 'session header' | 'per request';
  /** The server draws cards for it. */
  cardHost: boolean;
  /** What a deployment that serves the frozen surface serves this client. */
  onFrozen: 'frozen' | 'next';
}

/** Every way a client reaches the server, named for who does it. */
export const SURFACE_CLIENTS: Readonly<Record<string, SurfaceClient>> = {
  'ChatGPT, cards at initialize, 2025-06-18': { clientId: CHATGPT, protocol: '2025-06-18', declares: 'at initialize', cardHost: true, onFrozen: 'frozen' },
  'ChatGPT, cards at initialize, 2025-11-25': { clientId: CHATGPT, protocol: '2025-11-25', declares: 'at initialize', cardHost: true, onFrozen: 'frozen' },
  'ChatGPT, no session, 2025-11-25': { clientId: CHATGPT, protocol: '2025-11-25', declares: 'nothing', cardHost: true, onFrozen: 'frozen' },
  'ChatGPT, cards per request, 2026-07-28': { clientId: CHATGPT, protocol: '2026-07-28', declares: 'per request', cardHost: true, onFrozen: 'frozen' },
  'ChatGPT, nothing declared, 2026-07-28': { clientId: CHATGPT, protocol: '2026-07-28', declares: 'nothing', cardHost: true, onFrozen: 'frozen' },
  'unknown client, cards at initialize, 2025-11-25': { clientId: UNKNOWN, protocol: '2025-11-25', declares: 'at initialize', cardHost: true, onFrozen: 'frozen' },
  'unknown client, cards session header only, 2025-11-25': { clientId: UNKNOWN, protocol: '2025-11-25', declares: 'session header', cardHost: true, onFrozen: 'frozen' },
  'unknown client, cards per request, 2026-07-28': { clientId: UNKNOWN, protocol: '2026-07-28', declares: 'per request', cardHost: true, onFrozen: 'frozen' },
  'Codex, 2025-06-18': { clientId: CODEX, protocol: '2025-06-18', declares: 'nothing', cardHost: false, onFrozen: 'frozen' },
  'Codex, 2025-11-25': { clientId: CODEX, protocol: '2025-11-25', declares: 'nothing', cardHost: false, onFrozen: 'frozen' },
  'Codex, 2026-07-28': { clientId: CODEX, protocol: '2026-07-28', declares: 'nothing', cardHost: false, onFrozen: 'frozen' },
  'unknown client, 2025-11-25': { clientId: UNKNOWN, protocol: '2025-11-25', declares: 'nothing', cardHost: false, onFrozen: 'frozen' },
  'unknown client, 2026-07-28': { clientId: UNKNOWN, protocol: '2026-07-28', declares: 'nothing', cardHost: false, onFrozen: 'frozen' },
  'claude.ai, no session, 2025-11-25': { clientId: CLAUDE_AI, protocol: '2025-11-25', declares: 'nothing', cardHost: true, onFrozen: 'next' },
  'claude.ai, cards at initialize, 2025-11-25': { clientId: CLAUDE_AI, protocol: '2025-11-25', declares: 'at initialize', cardHost: true, onFrozen: 'next' },
  'claude.ai, cards per request, 2026-07-28': { clientId: CLAUDE_AI, protocol: '2026-07-28', declares: 'per request', cardHost: true, onFrozen: 'next' },
  'Claude Code, 2025-11-25': { clientId: CLAUDE_CODE, protocol: '2025-11-25', declares: 'nothing', cardHost: false, onFrozen: 'next' },
  'Claude Code, 2026-07-28': { clientId: CLAUDE_CODE, protocol: '2026-07-28', declares: 'nothing', cardHost: false, onFrozen: 'next' },
};

/** The origin every snapshot's server runs on: the cards' CSP names it. */
export const SURFACE_BASE_URL = 'https://chickpea.example.test';

/** A value with every object's keys sorted, so two snapshots compare as text. */
export function canonical(value: unknown): unknown {
  return Array.isArray(value) ? value.map(canonical)
    : typeof value === 'object' && value !== null
      ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical((value as Record<string, unknown>)[key])]))
      : value;
}

/** Canonical JSON text, as the fixture stores it. */
export function canonicalJson(value: unknown): string {
  return `${JSON.stringify(canonical(value), null, 2)}\n`;
}

/**
 * One server per client, on an empty fixture workspace: what a client is
 * served before it changes anything depends on the client and the
 * deployment, never on the workspace. `serverInput` adds to what the
 * handler gets, such as the surface its deployment serves.
 */
export async function captureSurface(
  client: SurfaceClient,
  serverInput: Record<string, unknown> = {},
): Promise<McpSurfaceSnapshot> {
  const f = await createManagementAdapterFixture(`surface_${createHash('sha256').update(JSON.stringify(client)).digest('hex').slice(0, 8)}`);
  try {
    const principal: McpAuthenticatedPrincipal = {
      betterAuthUserId: f.owner.binding.betterAuthUserId ?? 'ba_owner',
      userId: f.owner.user.id,
      membershipId: f.owner.membership.id,
      organizationId: f.owner.membership.organizationId,
      role: 'owner',
      clientId: client.clientId,
    };
    const fetch = workspaceManagementMcpFetch({ principal, service: f.service, baseUrl: SURFACE_BASE_URL, ...serverInput });
    const { request, server } = await connect(fetch, client);
    const resources = await listAll(request, 'resources/list', 'resources');
    const cards = [];
    for (const resource of resources as Array<{ uri: string; mimeType?: string }>) {
      if (resource.mimeType !== 'text/html;profile=mcp-app') continue;
      cards.push(withTextDigests(await request('resources/read', { uri: resource.uri })));
    }
    const topics = await request('tools/call', { name: 'get_guide', arguments: {} }) as { structuredContent?: { topics?: Array<{ topic: string }> } };
    const guide: Record<string, unknown> = { '': topics };
    for (const { topic } of topics.structuredContent?.topics ?? []) {
      guide[topic] = await request('tools/call', { name: 'get_guide', arguments: { topic } });
    }
    return {
      server,
      tools: await listAll(request, 'tools/list', 'tools'),
      resources,
      resourceTemplates: await listAll(request, 'resources/templates/list', 'resourceTemplates'),
      prompts: await listAll(request, 'prompts/list', 'prompts'),
      cards,
      guide,
      discoveryGuide: await request('resources/read', { uri: DISCOVERY_GUIDE_URI }),
    };
  } finally {
    await f.close();
  }
}

/** A card's HTML is the site's asset, so a snapshot holds its sha-256 in its place. */
function withTextDigests(read: unknown): unknown {
  const { contents, ...rest } = read as { contents: Array<{ text?: string }> };
  return {
    ...rest,
    contents: contents.map(({ text, ...content }) => ({
      ...content,
      ...(text === undefined ? {} : { textSha256: createHash('sha256').update(text).digest('hex') }),
    })),
  };
}

type Requester = (method: string, params: Record<string, unknown>) => Promise<unknown>;

/** Every page of a list. */
async function listAll(request: Requester, method: string, field: string): Promise<unknown[]> {
  const items: unknown[] = [];
  let cursor: string | undefined;
  do {
    const page = await request(method, cursor === undefined ? {} : { cursor }) as Record<string, unknown>;
    items.push(...page[field] as unknown[]);
    cursor = page.nextCursor as string | undefined;
  } while (cursor !== undefined);
  return items;
}

/** Connects as `client` does, and sends each later request as it would. */
async function connect(
  fetch: ReturnType<typeof workspaceManagementMcpFetch>,
  client: SurfaceClient,
): Promise<{ request: Requester; server: unknown }> {
  const capabilities = client.declares === 'at initialize' || client.declares === 'per request' ? CARD_EXTENSION : {};
  const base = { accept: 'application/json, text/event-stream', 'content-type': 'application/json', 'mcp-protocol-version': client.protocol };
  let id = 0;
  const send = async (headers: Record<string, string>, method: string, params: Record<string, unknown>) => {
    const response = await fetch(jsonRequest(headers, { jsonrpc: '2.0', id: ++id, method, params }));
    const body = await response.text();
    assert.equal(response.status, 200, `${method}: ${body}`);
    const json = body.trimStart().startsWith('{') ? body : body.split('\n').find((line) => line.startsWith('data: '))!.slice(6);
    const message = JSON.parse(json) as { result?: unknown; error?: unknown };
    assert.ok(message.result !== undefined, `${method}: ${json}`);
    return { response, result: message.result };
  };
  if (client.protocol === '2026-07-28') {
    const meta = {
      'io.modelcontextprotocol/protocolVersion': client.protocol,
      'io.modelcontextprotocol/clientInfo': { name: 'surface-client', version: '1.0.0' },
      'io.modelcontextprotocol/clientCapabilities': capabilities,
    };
    const request: Requester = async (method, params) => (await send(
      {
        ...base,
        'mcp-method': method,
        ...typeof params.name === 'string' ? { 'mcp-name': params.name } : {},
        ...typeof params.uri === 'string' ? { 'mcp-name': params.uri } : {},
      },
      method,
      { ...params, _meta: meta },
    )).result;
    return { request, server: await request('server/discover', {}) };
  }
  const initialize = await send(base, 'initialize', {
    protocolVersion: client.protocol,
    capabilities,
    clientInfo: { name: 'surface-client', version: '1.0.0' },
  });
  const named = initialize.response.headers.get('mcp-session-id');
  assert.equal(Boolean(named), client.declares === 'at initialize', 'only a client that declares cards at initialize gets a session');
  const session = client.declares === 'session header' ? 'chickpea-cards-surface' : named;
  const headers = { ...base, ...session ? { 'mcp-session-id': session } : {} };
  return { request: async (method, params) => (await send(headers, method, params)).result, server: initialize.result };
}

/** Values whose canonical JSON is at least this long are stored once, by digest. */
const SHARED_CHARACTERS = 1024;
const SHARED_KEY = '@shared';

/**
 * The fixture's form of a snapshot: every value at least SHARED_CHARACTERS
 * long, in canonical JSON, moves to `shared` under its digest, and
 * `{ "@shared": digest }` stands in its place. A tool, a schema or a guide
 * section that many clients get is stored once.
 */
export function sharedForm(value: unknown, shared: Record<string, unknown>): unknown {
  const inner = Array.isArray(value) ? value.map((item) => sharedForm(item, shared))
    : typeof value === 'object' && value !== null
      ? Object.fromEntries(Object.keys(value).sort().map((key) => {
          assert.notEqual(key, SHARED_KEY, `a served value has a ${SHARED_KEY} key`);
          return [key, sharedForm((value as Record<string, unknown>)[key], shared)];
        }))
      : value;
  const text = JSON.stringify(inner);
  if (text.length < SHARED_CHARACTERS) return inner;
  const digest = createHash('sha256').update(text).digest('hex').slice(0, 16);
  shared[digest] = inner;
  return { [SHARED_KEY]: digest };
}

/** The snapshot a fixture form stands for. */
export function resolvedForm(value: unknown, shared: Readonly<Record<string, unknown>>): unknown {
  if (Array.isArray(value)) return value.map((item) => resolvedForm(item, shared));
  if (typeof value !== 'object' || value === null) return value;
  const digest = (value as Record<string, unknown>)[SHARED_KEY];
  if (typeof digest === 'string') {
    assert.ok(digest in shared, `the fixture has no shared value ${digest}`);
    return resolvedForm(shared[digest], shared);
  }
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, resolvedForm(item, shared)]));
}

export interface SurfaceFixture {
  about: string;
  baseUrl: string;
  clients: Record<string, { client: SurfaceClient; surface: unknown }>;
  shared: Record<string, unknown>;
}

/** The fixture file's content for these clients' snapshots. */
export function surfaceFixture(about: string, snapshots: Readonly<Record<string, { client: SurfaceClient; surface: McpSurfaceSnapshot }>>): SurfaceFixture {
  const shared: Record<string, unknown> = {};
  const clients = Object.fromEntries(Object.entries(snapshots).map(([name, { client, surface }]) =>
    [name, { client, surface: sharedForm(surface, shared) }]));
  return { about, baseUrl: SURFACE_BASE_URL, clients, shared };
}

/** Up to `limit` JSON paths where two values differ, each with both sides. */
export function differences(expected: unknown, actual: unknown, limit = 12, path = '$'): string[] {
  if (JSON.stringify(canonical(expected)) === JSON.stringify(canonical(actual))) return [];
  const bothObjects = typeof expected === 'object' && expected !== null && typeof actual === 'object' && actual !== null &&
    Array.isArray(expected) === Array.isArray(actual);
  if (typeof expected === 'string' && typeof actual === 'string') {
    let at = 0;
    while (expected[at] === actual[at]) at += 1;
    const around = (text: string) => JSON.stringify(text.slice(Math.max(0, at - 40), at + 80));
    return [`${path}, from character ${at}: expected ${around(expected)}, got ${around(actual)}`];
  }
  if (!bothObjects) return [`${path}: expected ${brief(expected)}, got ${brief(actual)}`];
  const found: string[] = [];
  const keys = new Set([...Object.keys(expected), ...Object.keys(actual)]);
  for (const key of keys) {
    if (found.length >= limit) break;
    const name = (expected as Record<string, unknown>)[key] ?? (actual as Record<string, unknown>)[key];
    const label = Array.isArray(expected) && typeof (name as { name?: unknown })?.name === 'string'
      ? `${path}[${key}:${(name as { name: string }).name}]`
      : `${path}.${key}`;
    found.push(...differences((expected as Record<string, unknown>)[key], (actual as Record<string, unknown>)[key], limit - found.length, label));
  }
  return found;
}

function brief(value: unknown): string {
  const text = value === undefined ? 'nothing' : JSON.stringify(value);
  return text.length > 160 ? `${text.slice(0, 157)}...` : text;
}
