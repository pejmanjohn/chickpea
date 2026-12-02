import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createMcpHandler, McpServer, type Transport } from '@modelcontextprotocol/server';
import { z } from 'zod';

import { cardVersions, CARD_NAMES, type CardName } from '../src/mcp-cards/published.ts';
import { cardUriOn, CARD_URIS } from '../src/management/mcp-v5/cards.ts';
import { getGuide, surfacePlaybook } from '../src/management/mcp-v5/guide.ts';
import type { FiveZeroDeps } from '../src/management/mcp-v5/reads.ts';
import {
  clientSurface,
  FROZEN_CARD_VERSIONS,
  FROZEN_MCP_SURFACE,
  mcpSurface,
  MCP_SURFACE_VARIABLE,
  NEXT_ONLY_NAMES,
  nextOnlyNameIn,
  watchNextOnlyNames,
  type McpSurface,
} from '../src/management/mcp-v5/surface.ts';
import {
  FIVE_ZERO_TOOL_NAMES,
  FIVE_ZERO_TOOLS,
  registerFiveZeroTool,
  servedTool,
  servedToolNames,
  type FiveZeroTool,
  type FiveZeroToolName,
} from '../src/management/mcp-v5/tools.ts';
import type { McpAuthenticatedPrincipal } from '../src/auth/mcp-oauth-routes.ts';
import { createWorkspaceManagementMcpServer } from '../src/management/mcp.ts';
import type { WorkspaceManagementService } from '../src/management/service.ts';
import { PLAYBOOK_FROZEN, type Playbook } from '../src/management/playbook/index.ts';
import { jsonRequest } from './helpers/mcp-card-host.ts';

test('only unset or an explicit next serves next; any other value serves the frozen surface', (t) => {
  // The process's own environment is a fallback (envValue), so this test sets it itself.
  const before = process.env[MCP_SURFACE_VARIABLE];
  t.after(() => {
    if (before === undefined) delete process.env[MCP_SURFACE_VARIABLE];
    else process.env[MCP_SURFACE_VARIABLE] = before;
  });
  delete process.env[MCP_SURFACE_VARIABLE];
  const surface = (value: unknown) => mcpSurface(value === undefined ? {} : { [MCP_SURFACE_VARIABLE]: value });
  assert.equal(surface(undefined), 'next');
  assert.equal(mcpSurface(undefined), 'next');
  assert.equal(surface(''), 'next', 'a blank binding is unset, as envValue reads every variable');
  assert.equal(surface('next'), 'next');
  assert.equal(surface(' next '), 'next');
  assert.equal(surface('directory-1.0'), FROZEN_MCP_SURFACE);
  for (const typo of ['Next', 'nxt', 'directory-1.O', 'directory', 'off', 'false', '0']) {
    assert.equal(surface(typo), FROZEN_MCP_SURFACE, `${typo} fails closed`);
  }
  // On Node, the deployment's own environment sets it when no binding does.
  process.env[MCP_SURFACE_VARIABLE] = 'directory-1.0';
  assert.equal(mcpSurface(undefined), FROZEN_MCP_SURFACE);
  assert.equal(mcpSurface({ [MCP_SURFACE_VARIABLE]: 'next' }), 'next', 'a binding wins over the environment');
});

test('a frozen deployment serves next only to the Anthropic clients it names', () => {
  for (const clientId of [
    'https://claude.ai/oauth/mcp-oauth-client-metadata',
    'https://claude.ai/oauth/claude-code-client-metadata',
  ]) {
    assert.equal(clientSurface(FROZEN_MCP_SURFACE, clientId), 'next', clientId);
    assert.equal(clientSurface('next', clientId), 'next', clientId);
  }
  for (const clientId of [
    'https://chatgpt.com/oauth/client.json',
    'https://chatgpt.com/oauth/codex/client.json',
    'https://cursor.com/oauth/mcp-client.json',
    'client_registered_dynamically',
    'https://claude.ai/oauth/mcp-oauth-client-metadata/',
    'https://claude.ai.example/oauth/mcp-oauth-client-metadata',
  ]) {
    assert.equal(clientSurface(FROZEN_MCP_SURFACE, clientId), FROZEN_MCP_SURFACE, clientId);
    assert.equal(clientSurface('next', clientId), 'next', clientId);
  }
});

// Defect caught: a server built without its deployment's variable, or without its client, which the
// captures cannot see while next and the frozen surface are the same.
test('the server a deployment builds for a client takes its surface from the variable and the client ID', (t) => {
  const before = process.env[MCP_SURFACE_VARIABLE];
  t.after(() => {
    if (before === undefined) delete process.env[MCP_SURFACE_VARIABLE];
    else process.env[MCP_SURFACE_VARIABLE] = before;
  });
  delete process.env[MCP_SURFACE_VARIABLE];
  const built = (clientId: string, input: { env?: Record<string, unknown>; surface?: McpSurface }) =>
    (createWorkspaceManagementMcpServer({
      principal: { clientId } as McpAuthenticatedPrincipal,
      service: {} as WorkspaceManagementService,
      ...input,
    }) as unknown as { surface: McpSurface }).surface;
  const chatgpt = 'https://chatgpt.com/oauth/client.json';
  const claude = 'https://claude.ai/oauth/mcp-oauth-client-metadata';
  const frozen = { [MCP_SURFACE_VARIABLE]: 'directory-1.0' };
  assert.equal(built(chatgpt, { env: frozen }), FROZEN_MCP_SURFACE);
  assert.equal(built('client_registered_dynamically', { env: frozen }), FROZEN_MCP_SURFACE);
  assert.equal(built(chatgpt, { env: { [MCP_SURFACE_VARIABLE]: 'nxt' } }), FROZEN_MCP_SURFACE, 'a typo fails closed');
  assert.equal(built(claude, { env: frozen }), 'next');
  assert.equal(built(chatgpt, { env: {} }), 'next');
  assert.equal(built(chatgpt, {}), 'next');
  assert.equal(built(chatgpt, { env: frozen, surface: 'next' }), 'next', 'a given surface wins over the variable');
  assert.equal(built(claude, { surface: FROZEN_MCP_SURFACE }), 'next', 'and the client still decides');
});

const stubInput = z.strictObject({ name: z.string() });
const stubInputNext = z.strictObject({ name: z.string(), detail: z.string().optional() });
const stubOutput = z.strictObject({ name: z.string() });
const stubOutputNext = z.strictObject({ name: z.string(), detail: z.string() });

/** A later read that next changed every way a tool can, with the frozen surface keeping each. */
const CHANGED: FiveZeroTool = {
  title: 'Stub, renamed',
  description: 'Reads a stub, now with detail.',
  input: stubInputNext,
  output: stubOutputNext,
  frozen: {
    title: 'Stub',
    description: 'Reads a stub.',
    input: stubInput,
    output: { schema: stubOutput, from: ({ detail: _detail, ...frozen }) => frozen },
  },
  run: async (_deps, args) => ({ name: String(args.name), detail: 'next-only detail' }),
};

/** A tool next added. */
const ADDED: FiveZeroTool = {
  title: 'Added',
  description: 'A tool only next lists.',
  input: stubInput,
  output: stubOutput,
  frozen: 'absent',
  run: async (_deps, args) => ({ name: String(args.name) }),
};

/** One server with the given tools, as `surface` serves them, and a client of it: each answer's result, or its error. */
function stubServer(surface: McpSurface, tools: Record<string, FiveZeroTool>) {
  const handler = createMcpHandler(() => {
    const server = new McpServer({ name: 'stub', version: '0' });
    for (const [name, definition] of Object.entries(tools)) {
      registerFiveZeroTool(server, {} as FiveZeroDeps, name as FiveZeroToolName, definition, () => false, surface);
    }
    return server;
  }, { legacy: 'stateless' });
  return async (method: string, params: Record<string, unknown> = {}) => {
    const response = await handler.fetch(jsonRequest(
      { accept: 'application/json, text/event-stream', 'content-type': 'application/json', 'mcp-protocol-version': '2025-11-25' },
      { jsonrpc: '2.0', id: 1, method, params },
    ));
    const text = await response.text();
    const json = text.trimStart().startsWith('{') ? text : text.split('\n').find((line) => line.startsWith('data: '))!.slice(6);
    const message = JSON.parse(json) as { result?: any; error?: { code: number; message: string } };
    return message.result ?? { error: message.error };
  };
}

test('the frozen surface leaves a next-only tool unlisted and uncallable', async () => {
  const tools = { stub_read: CHANGED, stub_added: ADDED };
  const frozen = stubServer(FROZEN_MCP_SURFACE, tools);
  assert.deepEqual((await frozen('tools/list')).tools.map(({ name }: { name: string }) => name), ['stub_read']);
  const called = await frozen('tools/call', { name: 'stub_added', arguments: { name: 'a' } });
  assert.match(called.error?.message ?? '', /stub_added/, JSON.stringify(called));
  const next = stubServer('next', tools);
  assert.deepEqual((await next('tools/list')).tools.map(({ name }: { name: string }) => name), ['stub_read', 'stub_added']);
});

test('the frozen surface lists a changed tool as it froze, refuses next\'s new input, and drops next\'s new output', async () => {
  const frozen = stubServer(FROZEN_MCP_SURFACE, { stub_read: CHANGED });
  const [listed] = (await frozen('tools/list')).tools;
  assert.equal(listed.title, 'Stub');
  assert.equal(listed.description, 'Reads a stub.');
  assert.deepEqual(Object.keys(listed.inputSchema.properties), ['name']);
  assert.deepEqual(Object.keys(listed.outputSchema.properties), ['name']);
  const read = await frozen('tools/call', { name: 'stub_read', arguments: { name: 'a' } });
  assert.deepEqual(read.structuredContent, { name: 'a' });
  assert.ok(!JSON.stringify(read).includes('next-only detail'), 'not in the text block either');
  const refused = await frozen('tools/call', { name: 'stub_read', arguments: { name: 'a', detail: 'x' } });
  assert.equal(refused.isError, true, 'a strict frozen input refuses the field next added');

  const next = stubServer('next', { stub_read: CHANGED });
  const [nextListed] = (await next('tools/list')).tools;
  assert.equal(nextListed.title, 'Stub, renamed');
  assert.deepEqual(Object.keys(nextListed.inputSchema.properties), ['name', 'detail']);
  assert.deepEqual((await next('tools/call', { name: 'stub_read', arguments: { name: 'a', detail: 'x' } })).structuredContent,
    { name: 'a', detail: 'next-only detail' });
});

test('a frozen output that still carries a next field is refused, never served', async () => {
  const leaky: FiveZeroTool = { ...CHANGED, frozen: { output: { schema: stubOutput, from: (next) => next } } };
  const failed = await stubServer(FROZEN_MCP_SURFACE, { stub_read: leaky })('tools/call', { name: 'stub_read', arguments: { name: 'a' } });
  assert.equal(failed.isError, true);
  assert.ok(!JSON.stringify(failed).includes('next-only detail'));
});

// Defect caught: a tool next added that the frozen surface lists, or one whose name its logging never watches.
test('the frozen surface lists every tool but the ones next added, and each of those is a watched name', () => {
  const added = FIVE_ZERO_TOOL_NAMES.filter((name) => FIVE_ZERO_TOOLS[name].frozen === 'absent');
  assert.deepEqual(added, [
    'list_schedule_runs', 'list_board_tasks', 'get_board_task', 'create_board_task', 'claim_board_task', 'update_board_task',
    'ask_board_task', 'complete_board_task', 'preview_schedule', 'test_connection', 'inspect_connection',
  ]);
  assert.deepEqual(servedToolNames(FROZEN_MCP_SURFACE), FIVE_ZERO_TOOL_NAMES.filter((name) => !added.includes(name)));
  for (const name of added) assert.ok(NEXT_ONLY_NAMES.includes(name), `${name} is in NEXT_ONLY_NAMES`);
});

// Defect caught: connect_service's next-only field reaching the frozen surface, or next refusing a 1.0.0 call.
test('connect_service takes mcpTransport on next only', () => {
  const custom = { kind: 'mcp', name: 'Docs', url: 'https://mcp.example.com/sse', auth: 'none' };
  const call = (extra: Record<string, unknown>) => ({
    agentId: 'agent_support', version: '0123456789abcdef', idempotencyKey: 'k', custom: { ...custom, ...extra },
  });
  const frozen = servedTool(FIVE_ZERO_TOOLS.connect_service, FROZEN_MCP_SURFACE)!;
  const next = servedTool(FIVE_ZERO_TOOLS.connect_service, 'next')!;
  assert.equal(frozen.input.safeParse(call({ mcpTransport: 'sse' })).success, false);
  assert.equal(next.input.safeParse(call({ mcpTransport: 'sse' })).success, true);
  assert.equal(next.input.safeParse({ ...call({}), custom: { kind: 'api', name: 'A', hosts: ['api.example.com'], mcpTransport: 'sse' } }).success, false,
    'an API connection has no transport');
  assert.equal(frozen.input.safeParse(call({})).success, true);
  assert.ok(NEXT_ONLY_NAMES.includes('mcpTransport'));
  assert.ok(!frozen.description.includes('inspect_connection'));
});

test('the frozen surface names each card by a version it still serves', () => {
  for (const [card, version] of Object.entries(FROZEN_CARD_VERSIONS) as Array<[CardName, number]>) {
    assert.ok(cardVersions(card).includes(version), `${card} v${version} is served`);
    assert.equal(cardUriOn(card, FROZEN_MCP_SURFACE), `ui://chickpea/${card}-v${version}`);
  }
  for (const card of CARD_NAMES) assert.equal(cardUriOn(card, 'next'), CARD_URIS[card], 'next names the newest');
});

// Defect caught: a tool whose card the frozen surface has no version of, listed with no card but answered as
// if a card drew it, which tells a frozen card host's model that a card shows what nobody sees.
test('a tool whose card the frozen surface lacks is listed and answered there as one no card draws', async () => {
  const drawnByNewCard: FiveZeroTool = {
    title: 'Stub', description: 'Reads a stub.', input: stubInput, output: stubOutput,
    card: 'new-card' as CardName,
    run: async (_deps, args) => ({ name: String(args.name) }),
  };
  const handler = createMcpHandler(() => {
    const server = new McpServer({ name: 'stub', version: '0' });
    registerFiveZeroTool(server, {} as FiveZeroDeps, 'stub_read' as FiveZeroToolName, drawnByNewCard, () => true, FROZEN_MCP_SURFACE);
    return server;
  }, { legacy: 'stateless' });
  const send = async (method: string, params: Record<string, unknown>) => {
    const response = await handler.fetch(jsonRequest(
      { accept: 'application/json, text/event-stream', 'content-type': 'application/json', 'mcp-protocol-version': '2025-11-25' },
      { jsonrpc: '2.0', id: 1, method, params },
    ));
    const text = await response.text();
    return (JSON.parse(text.trimStart().startsWith('{') ? text : text.split('\n').find((line) => line.startsWith('data: '))!.slice(6)) as { result: any }).result;
  };
  const [listed] = (await send('tools/list', {})).tools;
  assert.equal(listed._meta.ui, undefined);
  assert.equal(listed._meta['openai/outputTemplate'], undefined);
  const read = await send('tools/call', { name: 'stub_read', arguments: { name: 'a' } });
  assert.deepEqual(read.structuredContent, { name: 'a' });
  assert.equal(read._meta, undefined, 'no card is named as drawing it');
});

test('the frozen surface reads its own copy of the playbook', () => {
  assert.equal(surfacePlaybook(FROZEN_MCP_SURFACE), PLAYBOOK_FROZEN);
  const changed: Playbook = {
    ...PLAYBOOK_FROZEN,
    topics: ['start'],
    about: { ...PLAYBOOK_FROZEN.about, start: 'A line only this playbook has.' },
    sections: { ...PLAYBOOK_FROZEN.sections, start: '# Start here\n\nOnly this playbook says this.\n' },
  };
  assert.deepEqual(getGuide({}, 'any', changed).topics, [{ topic: 'start', title: 'Start here', about: 'A line only this playbook has.' }]);
  assert.equal(getGuide({ topic: 'start' }, 'any', changed).guide, '# Start here\n\nOnly this playbook says this.');
  assert.equal(getGuide({ topic: 'research' }, 'any', changed).topic, undefined, 'a topic that playbook lacks is unknown');
});

test('a next-only name counts only as a whole word', () => {
  const names = ['inspect_connection', 'checkSpec'];
  assert.equal(nextOnlyNameIn('Call inspect_connection first.', names), 'inspect_connection');
  assert.equal(nextOnlyNameIn('{"nextStep":"Send checkSpec"}', names), 'checkSpec');
  assert.equal(nextOnlyNameIn('Call inspect_connections first.', names), undefined);
  assert.equal(nextOnlyNameIn('Call reinspect_connection first.', names), undefined);
  assert.equal(nextOnlyNameIn('Call inspect_connection first.', []), undefined);
});

test('the frozen surface logs a message that names a next-only name, and sends it as it is', async (t) => {
  const sent: unknown[] = [];
  const transport = { send: async (message: unknown) => { sent.push(message); } } as unknown as Transport;
  const warned: unknown[][] = [];
  t.mock.method(console, 'warn', (...args: unknown[]) => { warned.push(args); });
  watchNextOnlyNames(transport, ['inspect_connection']);
  const naming = { jsonrpc: '2.0', id: 1, result: { structuredContent: { nextStep: 'Call inspect_connection.' } } } as const;
  const plain = { jsonrpc: '2.0', id: 2, result: { structuredContent: { nextStep: 'Call get_agent.' } } } as const;
  await transport.send(naming);
  await transport.send(plain);
  assert.deepEqual(sent, [naming, plain]);
  assert.deepEqual(warned, [['[chickpea:management] the frozen MCP surface named a next-only name', '{"name":"inspect_connection"}']]);

  // With no next-only names, nothing is watched.
  const untouched = { send: async () => undefined } as unknown as Transport;
  const own = untouched.send;
  watchNextOnlyNames(untouched, []);
  assert.equal(untouched.send, own);
});
