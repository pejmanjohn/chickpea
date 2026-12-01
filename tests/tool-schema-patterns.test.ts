/**
 * OpenAI refuses a whole request when any one tool's JSON Schema `pattern` is
 * not a regex its validator compiles ("Invalid schema for function '<tool>':
 * '<pattern>' is not a 'regex'"), so one bad pattern fails every turn of an
 * Agent that mounts that tool before the model runs. This walks every tool a
 * Slack turn shows a model and every tool the management MCP server lists,
 * and checks each `pattern` the way that validator does.
 */
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

import { fauxAssistantMessage, fauxProvider, getCurrentTools, type Context } from '@earendil-works/pi-ai';
import { init, useDelivery, type AgentProps } from '@flue/runtime';
import { start } from '@flue/runtime/node';

import { compileAgentRunPlan, type AgentRunPlanParts } from '../src/agents/run-plan-resolution.ts';
import { useChickpeaSlackRuntimeCapabilities } from '../src/agents/slack-thread.ts';
import { preloadAllConnectorDetails } from '../src/connections/catalog/index.ts';
import { FROZEN_MCP_SURFACE } from '../src/management/mcp-v5/surface.ts';
import { parseSlackManagementSignal } from '../src/management/slack-tools.ts';
import { parseCurrentRequestEnvelope, serializeCurrentRequestEnvelope } from '../src/memory/tool-policy.ts';
import { slackPresentationIntentCapability } from '../src/slack/presentation-intent.ts';
import { captureSurface, SURFACE_CLIENTS } from './helpers/mcp-surface.ts';
import { installStubMcpServer, type StubMcpServer } from './helpers/stub-mcp-server.ts';
import { MCP_TOOLS, MCP_URL, withTestRunLane } from './helpers/test-run-lane.ts';

/**
 * Why OpenAI's validator refuses `pattern`, or undefined when it compiles.
 * It reads `[` inside a character class as the start of a nested class, as
 * the `v` flag does, so an unescaped `[` there leaves the class unclosed.
 * Otherwise it accepts what ECMAScript's `u` flag does. The `v` flag alone is
 * stricter than OpenAI: it also refuses a literal `-`, `/` or `|` in a class,
 * which OpenAI accepts and several of these tools carry.
 */
function patternRefusal(pattern: string): string | undefined {
  try {
    new RegExp(pattern, 'u');
  } catch (error) {
    return (error as Error).message;
  }
  let inClass = false;
  for (let at = 0; at < pattern.length; at += 1) {
    const char = pattern[at];
    if (char === '\\') at += 1;
    else if (char === '[' && inClass) return `unescaped "[" inside a character class at ${at}`;
    else if (char === '[') inClass = true;
    else if (char === ']') inClass = false;
  }
  return undefined;
}

/** Every `pattern` in a JSON Schema, and every `patternProperties` key, by its path. */
function patternsIn(schema: unknown, path: string, found: Array<{ path: string; pattern: string }> = []) {
  if (Array.isArray(schema)) {
    schema.forEach((item, index) => patternsIn(item, `${path}[${index}]`, found));
  } else if (typeof schema === 'object' && schema !== null) {
    for (const [key, value] of Object.entries(schema)) {
      if (key === 'pattern' && typeof value === 'string') {
        found.push({ path, pattern: value });
        continue;
      }
      if (key === 'patternProperties' && typeof value === 'object' && value !== null) {
        for (const pattern of Object.keys(value)) found.push({ path: `${path}.${key}`, pattern });
      }
      patternsIn(value, `${path}.${key}`, found);
    }
  }
  return found;
}

/** Each refused pattern as `<where> <tool> <field>: <pattern> (<why>)`. */
function refusals(where: string, tools: ReadonlyArray<{ name: string; schema: unknown }>): string[] {
  return tools.flatMap(({ name, schema }) => patternsIn(schema, '$').flatMap(({ path, pattern }) => {
    const why = patternRefusal(pattern);
    return why ? [`${where} ${name} ${path}: ${pattern} (${why})`] : [];
  }));
}

test('the check refuses what OpenAI refuses and accepts what it accepts', () => {
  // Each verdict was read from OpenAI's Responses API (gpt-6.1-terra) on 2026-12-01.
  assert.match(patternRefusal('^[A-Za-z0-9_.\\-[\\]]{1,64}$') ?? '', /unescaped "\[" inside a character class/);
  assert.ok(patternRefusal('^(unclosed$'));
  for (const accepted of [
    '^[A-Za-z0-9_.\\-\\[\\]]{1,64}$',
    '^[a-z0-9][a-z0-9_-]{0,127}$',
    '^[^/]+\\/.+$',
    "^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,128}$",
    '^\\/(?!\\/)\\S*$',
  ]) assert.equal(patternRefusal(accepted), undefined, accepted);
});

test('the walk reads a pattern wherever a schema carries one', () => {
  const schema = {
    properties: { pattern: { type: 'string', pattern: '^a$' }, list: { items: [{ propertyNames: { pattern: '^b$' } }] } },
    patternProperties: { '^c$': { pattern: '^d$' } },
  };
  assert.deepEqual(patternsIn(schema, '$').map(({ pattern }) => pattern).sort(), ['^a$', '^b$', '^c$', '^d$']);
});

let mcp: StubMcpServer;
before(async () => {
  await preloadAllConnectorDetails();
  mcp = installStubMcpServer(MCP_URL, Object.values(MCP_TOOLS));
});
after(() => mcp.restore());

test('no tool a Slack turn shows a model carries a pattern OpenAI refuses', async () => {
  const tools = await withTestRunLane(async (lane) => {
    const parts = await lane.parts();
    const { modelCredential: _credential, ...assignment } = parts.assignment;
    const plan = compileAgentRunPlan({ ...parts, assignment } as AgentRunPlanParts, { turn: lane.turn, instructions: 'Answer.', memoryEpoch: 1 });
    function SlackProbe({ id }: AgentProps) {
      const delivery = useDelivery();
      useChickpeaSlackRuntimeCapabilities(
        plan, id, slackPresentationIntentCapability(parseCurrentRequestEnvelope(delivery.body)), () => {}, () => {},
        parseSlackManagementSignal(delivery, plan) !== undefined, () => {}, undefined, undefined, () => {}, () => {},
      );
      return plan.instructions;
    }
    const faux = fauxProvider({ models: [{ id: 'test-run' }] });
    const seen: Context[] = [];
    faux.setResponses([(context: Context) => {
      seen.push(structuredClone(context));
      return fauxAssistantMessage('Done.');
    }]);
    const flue = await start({ agents: [{ agent: SlackProbe, name: 'tool-schema-patterns-probe' }], providers: [faux.provider] });
    try {
      const { turn } = lane;
      const ask = 'Where is order 42?';
      const envelope = serializeCurrentRequestEnvelope(ask, false, turn.userId, turn.messageTs, {
        schemaVersion: 2, progressiveStreamingOffered: false,
      });
      const handle = init(SlackProbe, { id: 'tool-schema-patterns' });
      await handle.read(await handle.dispatch({
        message: {
          kind: 'signal', type: 'slack.message', tagName: 'slack_message', body: `${ask}\n${envelope}`,
          attributes: {
            workspaceId: turn.workspaceId, channelId: turn.channelId, threadTs: turn.threadTs, slackUserId: turn.userId,
            eventId: 'Ev_patterns', messageTs: turn.messageTs, turnJobId: 'turn_patterns', conversationKind: 'im',
            requesterText: ask,
          },
        },
      } as Parameters<typeof handle.dispatch>[0]));
    } finally {
      await flue.stop();
    }
    assert.equal(seen.length, 1, 'the turn made one model request');
    return getCurrentTools(seen[0]!.messages);
  });
  const names = tools.map(({ name }) => name);
  assert.ok(names.includes('attach_file_to_connection'), 'the lane mounts the connection upload tool');
  assert.ok(names.length > 40, `the lane mounts every capability its parts offer (${names.length} tools)`);
  assert.deepEqual(refusals('Slack', tools.map(({ name, parameters }) => ({ name, schema: parameters }))), []);
});

test('no tool the management MCP server lists carries a pattern OpenAI refuses', async () => {
  const listings = [
    ['frozen', SURFACE_CLIENTS['ChatGPT, cards at initialize, 2025-11-25']!, { surface: FROZEN_MCP_SURFACE }],
    ['next', SURFACE_CLIENTS['Claude Code, 2025-11-25']!, { surface: 'next' }],
  ] as const;
  const refused: string[] = [];
  for (const [surface, client, input] of listings) {
    const { tools } = await captureSurface(client, input);
    const listed = tools as Array<{ name: string; inputSchema?: unknown; outputSchema?: unknown }>;
    assert.ok(listed.length > 0, `the ${surface} surface lists tools`);
    refused.push(...refusals(`MCP ${surface}`, listed.map(({ name, inputSchema, outputSchema }) => ({
      name, schema: { inputSchema, outputSchema },
    }))));
  }
  assert.deepEqual(refused, []);
});
