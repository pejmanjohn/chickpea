import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';

import { createWorkspaceManagementMcpServer } from '../src/management/mcp.ts';
import { guideFindings, guideVocabulary, type ListedTool } from '../src/management/playbook/names.ts';
import { verifyPluginGuide, type PluginGuideDeps } from '../scripts/verify-plugin-guide.ts';
import { FakeDeployment, fakeBrowser } from '../packages/cli/tests/helpers/fake-deployment.ts';
import { runCli, temporaryStore } from '../packages/cli/tests/helpers/run-cli.ts';
import { cardServer } from './helpers/mcp-card-host.ts';
import { createManagementAdapterFixture } from './helpers/management-adapter-fixture.ts';

const CLEAN = `---
name: clean
description: A synthetic skill that names only listed tools.
---

# Check an Agent

Call \`list_agents\`, then \`get_agent\` with its \`agentId\`.
For a schedule, follow \`get_guide\` topic \`schedule\`.
\`decline_change\` is for cards only. Don't call it.
`;

const STALE = `---
name: stale
description: A synthetic skill built against a newer server.
---

# Forecast a schedule

Call \`list_schedules\`, then forecast_schedule with its \`scheduleId\`.
`;

/** This commit's tool list, as `tools/list` returns it. */
async function savedToolList(t: TestContext, suffix: string): Promise<{ tools: ListedTool[] }> {
  const { send } = await cardServer(t, suffix);
  return (JSON.parse(await send('tools/list', {})) as { result: { tools: ListedTool[] } }).result;
}

function temporaryDirectory(t: TestContext): string {
  const directory = mkdtempSync(path.join(tmpdir(), 'chickpea-plugin-guide-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

/** A plugin laid out as the plugin repository is: plugins/chickpea/skills/<name>/SKILL.md. */
function pluginDirectory(t: TestContext, files: Record<string, string>): string {
  const root = temporaryDirectory(t);
  for (const [file, text] of Object.entries(files)) {
    const full = path.join(root, 'plugins/chickpea', file);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, text);
  }
  return root;
}

async function verify(argv: string[], deps: Partial<PluginGuideDeps> = {}) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const code = await verifyPluginGuide(argv, {
    store: temporaryStore(),
    fetch,
    stdout: (line) => stdout.push(line),
    stderr: (line) => stderr.push(line),
    ...deps,
  });
  return { code, stdout, stderr };
}

test('the check fails on a skill that names a tool the server lacks, at its file and line, and passes the clean one alone', async (t) => {
  const tools = path.join(temporaryDirectory(t), 'tools.json');
  writeFileSync(tools, JSON.stringify(await savedToolList(t, 'plugin_guide_saved')));
  const plugin = pluginDirectory(t, { 'skills/clean/SKILL.md': CLEAN, 'skills/stale/SKILL.md': STALE });

  const both = await verify([plugin, '--tools', tools]);
  assert.equal(both.code, 1, both.stderr.join('\n'));
  const stale = path.join(plugin, 'plugins/chickpea/skills/stale/SKILL.md');
  assert.deepEqual(both.stdout.slice(0, -1), [`${stale}:8: forecast_schedule: no listed tool, and no name or value a listed tool's schema lists`]);
  assert.match(both.stdout.at(-1)!, new RegExp(`^verify:plugin-guide: 1 name in 1 of 2 skills is not served by ${tools} \\(\\d+ tools\\)\\.$`));

  rmSync(path.dirname(stale), { recursive: true });
  const alone = await verify([path.join(plugin, 'plugins/chickpea'), '--tools', tools]);
  assert.equal(alone.code, 0, alone.stdout.join('\n'));
  assert.match(alone.stdout.join('\n'), /^verify:plugin-guide: every name in 1 skill is served by .+ \(\d+ tools\)\.$/);
});

test('each rule reports the line and the name it refuses', async (t) => {
  const vocabulary = guideVocabulary((await savedToolList(t, 'plugin_guide_rules')).tools);
  const text = [
    'Call `inspect_workspace` first.',
    'Then forecast_schedule.',
    'Send `agent.shoeSize`.',
    'Call `decline_change` to undo.',
    'See `get_guide` topic `status`.',
    'See `get_guide` topic `edit`.',
    'Call `get_guide` first.',
    'Call `list_agents`, then `get_agent` with `agentId`; never call `confirm_change`.',
  ].join('\n');
  const notListed = 'no listed tool, and no name or value a listed tool\'s schema lists';
  assert.deepEqual(guideFindings(text, vocabulary, 'edit').map(({ line, name, reason }) => `${line} ${name}: ${reason}`), [
    '1 inspect_workspace: a 4.x name',
    `2 forecast_schedule: ${notListed}`,
    `3 shoeSize: in \`agent.shoeSize\`, ${notListed}`,
    '4 decline_change: a card-only tool, named outside a line that says never to call it',
    '5 status: no topic get_guide serves',
    '6 edit: the topic of the section that names it',
    '7 get_guide: named without a topic: write `get_guide` topic `name`',
  ]);
  assert.deepEqual(guideFindings(text, vocabulary).filter(({ line }) => line === 6), [], 'without a topic, a guide may name any topic get_guide serves');
});

test('a lowercase word the skill\'s own files use is the skill\'s, but a tool name or a camelCase field never is', async (t) => {
  const tools = path.join(temporaryDirectory(t), 'tools.json');
  writeFileSync(tools, JSON.stringify(await savedToolList(t, 'plugin_guide_own')));
  const plugin = pluginDirectory(t, {
    'skills/own/SKILL.md': '# Own\n\nIts script prints `skip` for a server it leaves out.\nThen call `forecast_schedule`.\nSend `agent.shoeSize`.\n',
    'skills/own/scripts/list.mjs': 'console.log({ skip: "local", shoeSize: 9 }); // forecast_schedule\n',
  });
  const { code, stdout } = await verify([plugin, '--tools', tools]);
  assert.equal(code, 1);
  const skill = path.join(plugin, 'plugins/chickpea/skills/own/SKILL.md');
  assert.deepEqual(stdout.slice(0, -1).map((line) => line.split(': ').slice(0, 2).join(': ')), [
    `${skill}:4: forecast_schedule`,
    `${skill}:5: shoeSize`,
  ]);
});

test('without --tools, the check lists the tools through the chickpea CLI\'s session for the .mcp.json origin', async (t) => {
  const f = await createManagementAdapterFixture('plugin_guide_live');
  t.after(() => f.close());
  const deployment: FakeDeployment = new FakeDeployment({
    createMcpServer: () => createWorkspaceManagementMcpServer({
      principal: {
        betterAuthUserId: f.owner.binding.betterAuthUserId!,
        userId: f.owner.user.id,
        membershipId: f.owner.membership.id,
        organizationId: f.owner.membership.organizationId,
        role: 'owner',
        clientId: 'plugin_guide_live',
      },
      service: f.service,
      baseUrl: deployment.url,
    }),
  });
  await deployment.start();
  t.after(() => deployment.stop());
  const plugin = pluginDirectory(t, {
    '.mcp.json': JSON.stringify({ mcpServers: { chickpea: { type: 'http', url: `${deployment.url}/mcp` } } }),
    'skills/clean/SKILL.md': CLEAN,
    'skills/stale/SKILL.md': STALE.replace('forecast_schedule', '`decline_change`'),
  });

  const signedOut = await verify([plugin]);
  assert.equal(signedOut.code, 1);
  assert.deepEqual(signedOut.stderr, [`verify:plugin-guide: No saved session for ${deployment.url}. Sign in with: chickpea login ${deployment.url}`]);

  const store = temporaryStore();
  const login = await runCli(['login', deployment.url], { store, openBrowser: fakeBrowser, loginTimeoutMs: 10_000 });
  assert.equal(login.code, 0, login.stderr);
  const live = await verify([plugin], { store });
  assert.equal(live.code, 1, live.stderr.join('\n'));
  // A card-only tool is known only by its _meta, and get_guide's topics only by its output schema.
  assert.deepEqual(live.stdout.slice(0, -1), [
    `${path.join(plugin, 'plugins/chickpea/skills/stale/SKILL.md')}:8: decline_change: a card-only tool, named outside a line that says never to call it`,
  ]);
  assert.match(live.stdout.at(-1)!, new RegExp(`not served by ${deployment.url} \\(\\d+ tools\\)\\.$`));
});

test('npm run verify:plugin-guide asks for the CLI sign-in when no session is saved', (t) => {
  const plugin = pluginDirectory(t, {
    '.mcp.json': JSON.stringify({ mcpServers: { chickpea: { type: 'http', url: 'http://127.0.0.1:9/mcp' } } }),
    'skills/clean/SKILL.md': CLEAN,
  });
  const result = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/verify-plugin-guide.ts', plugin], {
    encoding: 'utf8',
    env: { ...process.env, XDG_CONFIG_HOME: temporaryDirectory(t) },
  });
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, 'verify:plugin-guide: No saved session for http://127.0.0.1:9. Sign in with: chickpea login http://127.0.0.1:9\n');
});
