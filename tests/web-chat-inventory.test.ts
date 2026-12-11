import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';

import { DISPLAY_TYPES } from '../src/web-chat/display-model.ts';
import { loadSlackRenderer, webChatFixtures } from './helpers/web-chat-fixtures.ts';

const SRC = new URL('../src/', import.meta.url);

/** A file that builds Slack blocks or stream chunks names one of these as an object's `type`. */
const BLOCK_LITERAL = /\btype: '(section|actions|context|markdown|input|header|divider|rich_text|table|data_table|card|carousel|container|data_visualization|markdown_text|task_update)'/;

/** Files that name those types for something a DM never shows. */
const NOT_SLACK_MESSAGES: Record<string, string> = {
  'web-chat/display-model.ts': 'the projection itself',
  'mcp-cards/card-model.ts': 'MCP card events, not Block Kit',
  'slack/lists/schema.ts': 'Slack Lists cells',
  'slack/lists/fields.ts': 'Slack Lists cells',
  'slack/canvases/service.ts': 'canvas document content',
};

/** Types the emitters name that a DM message never draws, and the only files that may name them. */
const NOT_IN_A_DM: Record<string, string[]> = {
  header: ['slack/app-home.ts'],
  divider: ['slack/app-home.ts'],
  home: ['slack/app-home.ts'],
  // A modal's view. Web chat draws modals in delivery step 5.
  modal: ['slack/board-ask-modal.ts', 'slack/ui/key-card.ts', 'slack/ui/render-form.ts'],
  // A card's hero_image, which the projection reads as part of the card.
  image: ['slack/ui/render-display.ts'],
};

/** A `type` computed at run time, by the expression that computes it. Each is covered by a listed type. */
const COMPUTED: Record<string, string> = {
  'spec.type': 'a chart type: DISPLAY_TYPES.charts',
  'column.type': 'a present_table column kind, not a block',
  'v.optional': 'the present_table input schema',
};

function sourceFiles(directory = ''): string[] {
  return readdirSync(new URL(directory, SRC), { withFileTypes: true }).flatMap((entry) => (
    entry.isDirectory() ? sourceFiles(`${directory}${entry.name}/`) : entry.name.endsWith('.ts') ? [`${directory}${entry.name}`] : []
  ));
}

/** Chart types reach Slack through one computed `type`, so no emitter or fixture names each. */
const { charts: _charts, ...NAMED_TYPES } = DISPLAY_TYPES;
const LISTED = new Set<string>(Object.values(DISPLAY_TYPES).flat());
const NAMED = new Set<string>(Object.values(NAMED_TYPES).flat());

test('every block, element and chunk type Chickpea\'s Slack emitters name is one the web chat draws', () => {
  const emitters = sourceFiles().filter((file) => !(file in NOT_SLACK_MESSAGES))
    .map((file) => ({ file, source: readFileSync(new URL(file, SRC), 'utf8') }))
    .filter(({ source }) => BLOCK_LITERAL.test(source));
  assert.ok(emitters.length >= 15, `found ${emitters.length} emitting files`);
  for (const required of ['slack/message-format.ts', 'slack/ui/render.ts', 'slack/ui/render-display.ts', 'slack/ui/render-form.ts',
    'slack/ui/render-interactive.ts', 'slack/table-presentation.ts', 'slack/agent-view-presentation.ts', 'slack/web-client-presenter.ts']) {
    assert.ok(emitters.some(({ file }) => file === required), `${required} is scanned`);
  }
  const seen = new Set<string>();
  for (const { file, source } of emitters) {
    for (const [, literal, computed] of source.matchAll(/\btype: (?:'([a-z_]+)'|([a-z_$][\w$.]*)\s*(?=[,}(]))/g)) {
      if (computed !== undefined) {
        assert.ok(computed in COMPUTED, `${file} computes a type from \`${computed}\`: name what it can be in COMPUTED and list any new type`);
        continue;
      }
      seen.add(literal!);
      if (LISTED.has(literal!)) continue;
      assert.ok(
        NOT_IN_A_DM[literal!]?.includes(file),
        `${file} emits type '${literal}', which the web chat projection and renderer do not list. ` +
        'Add it to src/web-chat/display-model.ts and assets/admin-ui/slack-render.js, or to NOT_IN_A_DM with the reason a DM never shows it.',
      );
    }
  }
  for (const type of NAMED) assert.ok(seen.has(type), `'${type}' is listed but no emitter names it`);
});

test('the renderer lists exactly the types the projection lists', () => {
  assert.deepEqual(JSON.parse(JSON.stringify(loadSlackRenderer().TYPES)), DISPLAY_TYPES);
});

test('the golden fixtures hold every listed type', async () => {
  const recorded = JSON.stringify(Object.values(await webChatFixtures()));
  for (const type of NAMED) assert.ok(recorded.includes(`"type":"${type}"`), `no fixture holds a '${type}'`);
});
