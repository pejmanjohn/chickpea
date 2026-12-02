/**
 * X8: a key's first listing of a server with more tools than Chickpea reads
 * at once keeps only the granted tools it read, and names the others with
 * each door's next step. A row no listing recorded can't say whether its grant
 * was made on this server or carried from another one, so nothing unlisted is
 * kept. Driven through the plugin, the setup page and get_setup_status against
 * the gauntlet target's real /mcp/many (100 tools, 25 to a page), in process.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { AGENT_ID, createDoorFixture, TARGET_ORIGIN, useSetupLink, withTargetNetwork, type DoorFixture, type McpToolResult } from '../qa/connection-gauntlet/harness.ts';
import { createGauntletTarget, memoryTargetState } from '../qa/connection-gauntlet/target/app.ts';
import { GAUNTLET } from '../qa/connection-gauntlet/target/credentials.ts';
import { manyToolName } from '../qa/connection-gauntlet/target/many.ts';

const TOOL_1 = manyToolName(1);
const TOOL_80 = manyToolName(80);
let fixtures = 0;

async function run(body: (f: DoorFixture) => Promise<void>): Promise<void> {
  const target = createGauntletTarget(memoryTargetState());
  const f = await createDoorFixture(`tools-past-first-listing-${fixtures += 1}`);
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

async function stored(f: DoorFixture) {
  const account = (await f.config.listConnectionAccounts(f.workspaceId)).find(({ label }) => label === 'Many');
  assert.equal(account?.policy.kind, 'mcp');
  return account!.policy.kind === 'mcp' ? account!.policy : undefined!;
}

/** The person enters the key in the one field the setup link asks for. */
async function enterKey(f: DoorFixture, setup: { url: string; setupToken: string }) {
  const [field] = (await f.management.getSetup(setup.setupToken))?.target.formFields ?? [];
  assert.ok(field, 'the setup link asks for a key');
  return useSetupLink(f, setup.url, { [field]: GAUNTLET.key });
}

/** The person enters the key on the setup link, and the coding agent reads get_setup_status. */
async function keyThroughSetupPage(f: DoorFixture, setup: { url: string; setupToken: string }) {
  const page = await enterKey(f, setup);
  const status = structured(await f.mcpTool('get_setup_status', { setupToken: setup.setupToken }));
  return { page, status };
}

// Defect caught (X8, #924 review Medium 2): a first key save dropped a granted tool past the 64 it read, and nothing said so.
test('a fresh connection granting tool 80 drops it at its first key save, names it, and the coding agent adds it back', () => run(async (f) => {
  const connected = structured(await f.mcpTool('connect_service', {
    agentId: AGENT_ID, version: await version(f), idempotencyKey: 'x8-fresh',
    custom: { kind: 'mcp', name: 'Many', url: `${TARGET_ORIGIN}/mcp/many`, auth: 'key', allowedTools: [TOOL_1, TOOL_80] },
  }));
  const { page, status } = await keyThroughSetupPage(f, connected.setup);
  assert.equal(page.kind, 'saved', JSON.stringify(page));
  assert.deepEqual(page.warnings, [
    'Many has more tools than Chickpea read, and many_080 wasn\'t among them, so your Agent can\'t use it yet. Ask for it again by name, in Slack or in your coding agent, and Chickpea will look further for it.',
  ]);
  assert.deepEqual((await stored(f)).allowedTools, [TOOL_1], 'nothing unlisted is kept');
  assert.equal(status.status, 'done');
  assert.deepEqual(status.toolsNotFound, {
    tools: [TOOL_80],
    nextStep: 'Many lists more tools than Chickpea read when it was set up, and many_080 wasn\'t among them, so the Agent can\'t use it yet. Add it again now: call update_connection with addTools ["many_080"], which reads further through Many\'s tools to find it.',
  });

  // What the coding agent does next, as nextStep says.
  structured(await f.mcpTool('update_connection', {
    agentId: AGENT_ID, connectionId: 'many', version: await version(f), changes: { addTools: [TOOL_80] }, idempotencyKey: 'x8-add',
  }));
  assert.deepEqual((await stored(f)).allowedTools, [TOOL_1, TOOL_80]);
}));

// Defect caught (X8 fix round 1): a grant made on one server survived a move to a server that pages, so a tool of
// the same name past the pages read became callable without a new choice.
test('a URL move to a paging server drops a tool granted on the old server that the first listing did not reach, and names it', () => run(async (f) => {
  // On the old server, tool 80 is listed and chosen.
  const connected = structured(await f.mcpTool('connect_service', {
    agentId: AGENT_ID, version: await version(f), idempotencyKey: 'x8-move',
    custom: { kind: 'mcp', name: 'Many', url: `${TARGET_ORIGIN}/mcp/many`, auth: 'key', allowedTools: [TOOL_1] },
  }));
  assert.equal((await enterKey(f, connected.setup)).kind, 'saved');
  structured(await f.mcpTool('update_connection', {
    agentId: AGENT_ID, connectionId: 'many', version: await version(f), changes: { addTools: [TOOL_80] }, idempotencyKey: 'x8-move-add',
  }));
  assert.deepEqual((await stored(f)).allowedTools, [TOOL_1, TOOL_80]);

  const moved = structured(await f.mcpTool('update_connection', {
    agentId: AGENT_ID, connectionId: 'many', version: await version(f), changes: { url: `${TARGET_ORIGIN}/mcp/many-v2` }, idempotencyKey: 'x8-moved',
  }));
  assert.ok(moved.setup?.url, JSON.stringify(moved));
  const before = await stored(f);
  assert.deepEqual(before.allowedTools, [TOOL_1, TOOL_80], 'the grant moves with the URL until the new server is listed');
  assert.equal(before.toolsListed, undefined, 'a destination change clears the listing record');

  const { page, status } = await keyThroughSetupPage(f, moved.setup);
  assert.deepEqual((await stored(f)).allowedTools, [TOOL_1], 'a tool of the same name the new listing shows carries over; tool 80 does not');
  assert.deepEqual(status.toolsNotFound?.tools, [TOOL_80]);
  assert.equal(page.warnings?.length, 1);
}));

test('a first key save that reads the server to its end keeps only the tools it lists and names none, as before', () => run(async (f) => {
  const connected = structured(await f.mcpTool('connect_service', {
    agentId: AGENT_ID, version: await version(f), idempotencyKey: 'x8-whole',
    custom: { kind: 'mcp', name: 'Many', url: `${TARGET_ORIGIN}/mcp/bearer`, auth: 'key', allowedTools: ['gauntlet_read', TOOL_80] },
  }));
  const { page, status } = await keyThroughSetupPage(f, connected.setup);
  assert.equal(page.kind, 'saved', JSON.stringify(page));
  assert.doesNotMatch(page.sentence, /more tools than Chickpea read/);
  const policy = await stored(f);
  assert.deepEqual(policy.allowedTools, ['gauntlet_read']);
  assert.equal(policy.toolsListed?.more, undefined);
  assert.equal(status.toolsNotFound, undefined);
}));
