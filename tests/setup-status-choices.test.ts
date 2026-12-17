/**
 * C (plugin study 12-15): once a setup link is done, get_setup_status says
 * what the person chose in Chickpea that the coding agent didn't ask for, so
 * the coding agent keeps it. For a custom MCP server, that is the tools this
 * Agent may call beside the ones the link asked for; test_connection and
 * check_agent say how many of the server's tools this Agent may call when
 * that differs from what the server lists. Driven through the plugin, the
 * setup page and Admin against the gauntlet target's real servers, in
 * process.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  AGENT_ID, createDoorFixture, signInThrough, TARGET_ORIGIN, useSetupLink, withTargetNetwork, type DoorFixture, type McpToolResult,
} from '../qa/connection-gauntlet/harness.ts';
import { createGauntletTarget, memoryTargetState } from '../qa/connection-gauntlet/target/app.ts';
import { GAUNTLET } from '../qa/connection-gauntlet/target/credentials.ts';
import { manyToolName } from '../qa/connection-gauntlet/target/many.ts';

let fixtures = 0;

async function run(body: (f: DoorFixture) => Promise<void>): Promise<void> {
  const target = createGauntletTarget(memoryTargetState());
  const f = await createDoorFixture(`setup-status-choices-${fixtures += 1}`);
  try {
    await withTargetNetwork(target, () => body(f));
  } finally {
    target.closeStreams();
    f.close();
  }
}

function structured(result: McpToolResult): Record<string, any> {
  assert.notEqual(result.isError, true, JSON.stringify(result));
  return result.structuredContent!;
}

async function version(f: DoorFixture): Promise<string> {
  return structured(await f.mcpTool('get_agent', { agentId: AGENT_ID })).version as string;
}

/** The coding agent connects a custom MCP server: the gauntlet's sign-in server lists gauntlet_read and gauntlet_write. */
async function connectSignIn(f: DoorFixture, allowedTools?: string[]): Promise<{ url: string; setupToken: string }> {
  const connected = structured(await f.mcpTool('connect_service', {
    agentId: AGENT_ID, version: await version(f), idempotencyKey: 'choices-sign-in',
    custom: { kind: 'mcp', name: 'Notes', url: `${TARGET_ORIGIN}/mcp/oauth-dcr`, auth: 'sign_in', ...allowedTools ? { allowedTools } : {} },
  }));
  return connected.setup;
}

/** The person chooses the Agent's tools in Admin's tool editor, which opens after a sign-in made there. */
async function chooseInAdmin(f: DoorFixture, allowedTools: string[]): Promise<void> {
  const account = (await f.config.listConnectionAccounts(f.workspaceId)).find(({ label }) => label === 'Notes')!;
  const saved = await f.admin('PUT', `/admin/api/agents/${AGENT_ID}/connections/${account.id}/mcp/tools`, {
    expectedRevision: account.revision, allowedTools,
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
}

async function status(f: DoorFixture, setupToken: string): Promise<Record<string, any>> {
  return structured(await f.mcpTool('get_setup_status', { setupToken }));
}

// Defect caught: the person turned on every tool, and the coding agent, told only "done", took it for a Chickpea bug and
// narrowed the tools back without asking.
test('after the person allows more tools than were asked for, get_setup_status names them with both counts and says to keep them', () => run(async (f) => {
  const setup = await connectSignIn(f, ['gauntlet_read']);
  assert.equal((await signInThrough(f, setup.url)).kind, 'connected');
  await chooseInAdmin(f, ['gauntlet_read', 'gauntlet_write']);

  const done = await status(f, setup.setupToken);
  assert.equal(done.status, 'done');
  assert.deepEqual(done.chosen, {
    tools: { asked: 1, allowed: 2, added: ['gauntlet_write'] },
    nextStep: 'After you asked, the person chose which Notes tools this Agent may call: 2 of them, where you asked for 1. Keep what they chose, and ask them before you change it.',
  });
}));

test('a done sign-in whose tools are the ones asked for reports no choice, and the tests say how many of the listed tools the Agent may call', () => run(async (f) => {
  const setup = await connectSignIn(f, ['gauntlet_read']);
  assert.equal((await signInThrough(f, setup.url)).kind, 'connected');

  const done = await status(f, setup.setupToken);
  assert.equal(done.status, 'done');
  assert.equal(done.chosen, undefined);

  // The server lists two tools; the Agent may call the one asked for.
  const tested = structured(await f.mcpTool('test_connection', { agentId: AGENT_ID, connectionId: 'notes' }));
  assert.deepEqual([tested.tools.total, tested.toolsOnServer.total, tested.toolsAllowed], [2, 2, { total: 1 }]);
  assert.equal(tested.summary, 'Notes answered with its sign-in and listed 2 tools. This Agent may call 1 of them.');
  const checked = structured(await f.mcpTool('check_agent', { agentId: AGENT_ID }));
  const line = checked.checks.find(({ connectionId }: { connectionId?: string }) => connectionId === 'notes');
  assert.equal(line.detail, 'Answered and listed 2 tools; this Agent may call 1.');

  // Once the Agent may call every tool the server lists, one number says it.
  await chooseInAdmin(f, ['gauntlet_read', 'gauntlet_write']);
  const all = structured(await f.mcpTool('test_connection', { agentId: AGENT_ID, connectionId: 'notes' }));
  assert.deepEqual(all.toolsAllowed, { total: 2 });
  assert.equal(all.summary, 'Notes answered with its sign-in and listed 2 tools.');
  const again = structured(await f.mcpTool('check_agent', { agentId: AGENT_ID }));
  assert.equal(again.checks.find(({ connectionId }: { connectionId?: string }) => connectionId === 'notes').detail, 'Answered and listed 2 tools.');
}));

test('a link that named no tools asked for every tool the server lists, so a tool the person turns off is removed', () => run(async (f) => {
  const setup = await connectSignIn(f);
  assert.equal((await signInThrough(f, setup.url)).kind, 'connected');
  assert.equal((await status(f, setup.setupToken)).chosen, undefined, 'the first listing allowed every tool, as asked');

  await chooseInAdmin(f, ['gauntlet_read']);
  assert.deepEqual((await status(f, setup.setupToken)).chosen, {
    tools: { asked: 2, allowed: 1, removed: ['gauntlet_write'] },
    nextStep: 'After you asked, the person chose which Notes tools this Agent may call: 1 of them, where you asked for 2. Keep what they chose, and ask them before you change it.',
  });
}));

test('a tool asked for that the server doesn\'t list is no one\'s choice: get_setup_status says to check its name', () => run(async (f) => {
  const connected = structured(await f.mcpTool('connect_service', {
    agentId: AGENT_ID, version: await version(f), idempotencyKey: 'choices-key',
    custom: { kind: 'mcp', name: 'Notes', url: `${TARGET_ORIGIN}/mcp/bearer`, auth: 'key', allowedTools: ['gauntlet_read', 'gauntlet_reed'] },
  }));
  const setup = connected.setup as { url: string; setupToken: string };
  const [field] = (await f.management.getSetup(setup.setupToken))?.target.formFields ?? [];
  assert.equal((await useSetupLink(f, setup.url, { [field!]: GAUNTLET.key })).kind, 'saved');

  const done = await status(f, setup.setupToken);
  assert.equal(done.toolsNotFound, undefined, 'the listing read the server to its end');
  assert.deepEqual(done.chosen, {
    tools: { asked: 2, allowed: 1, notListed: ['gauntlet_reed'] },
    nextStep: 'gauntlet_reed, which you asked for, isn\'t among the tools Notes lists, so this Agent can\'t call it. Check its name with test_connection toolSearch.',
  });
}));

// Defect caught (#1011 review): a sign-in link's scopes are OAuth scopes, so a tool asked for past the first listing
// was named as one the server doesn't list, with a step to check its name instead of adding it again.
test('a sign-in whose first listing stops before a tool asked for names it in toolsNotFound, as a key does', () => run(async (f) => {
  const connected = structured(await f.mcpTool('connect_service', {
    agentId: AGENT_ID, version: await version(f), idempotencyKey: 'choices-many',
    custom: { kind: 'mcp', name: 'Many', url: `${TARGET_ORIGIN}/mcp/oauth-many`, auth: 'sign_in', allowedTools: [manyToolName(1), manyToolName(80)] },
  }));
  const page = await signInThrough(f, connected.setup.url);
  assert.equal(page.kind, 'connected', JSON.stringify(page));
  // The sign-in's page says so too, after its heading.
  assert.ok(page.sentence.endsWith('Many has more tools than Chickpea read, and many_080 wasn\'t among them, so your Agent can\'t use it yet. Ask for it again by name, in Slack or in your coding agent, and Chickpea will look further for it.'), page.sentence);

  const done = await status(f, connected.setup.setupToken);
  assert.equal(done.status, 'done');
  assert.deepEqual(done.toolsNotFound?.tools, [manyToolName(80)]);
  assert.equal(done.chosen, undefined, 'a tool the listing didn\'t reach is left to toolsNotFound');
}));
