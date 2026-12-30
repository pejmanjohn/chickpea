import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';

import ts from 'typescript';

import { DISPLAY_TYPES } from '../src/web-chat/display-model.ts';
import { loadSlackRenderer, webChatFixtures } from './helpers/web-chat-fixtures.ts';

const SRC = new URL('../src/', import.meta.url);

/** The block and chunk types Slack messages are built from. A file outside src/slack/ that names one is an emitter too. */
const MESSAGE_TYPES = new Set(['section', 'actions', 'context', 'markdown', 'input', 'header', 'divider', 'rich_text', 'table',
  'data_table', 'card', 'carousel', 'container', 'data_visualization', 'markdown_text', 'task_update']);

/** Scanned files whose objects with a `type` are never Slack message content. */
const NOT_SLACK_MESSAGES: Record<string, string> = {
  'web-chat/display-model.ts': 'the projection itself',
  'mcp-cards/card-model.ts': 'MCP card events, not Block Kit',
  'slack/lists/schema.ts': 'Slack Lists cells',
  'slack/lists/fields.ts': 'Slack Lists cells',
  'slack/lists/service.ts': 'Slack Lists cells',
  'slack/canvases/service.ts': 'canvas document content',
  'slack/agent-apps/service.ts': 'Agent app lifecycle events',
};

const MODAL = 'a modal\'s view, which the projection reads as a modal (displayModal), not as a message';
const SIGNAL = 'a signal to the model';
const MODEL_INPUT = 'a part of the model\'s input';
const ICON = 'an uploaded icon\'s media type';
const TOOL_INPUT = 'a presentation tool\'s input or its schema; the renderers name the Slack types';

/**
 * A `type` in an emitter that a DM message never draws: by file, the literal
 * or the expression as written, and what it is. `{ type }` is the shorthand.
 */
const NOT_IN_A_DM: Record<string, Record<string, string>> = {
  'slack/app-home.ts': { header: 'the App Home view', divider: 'the App Home view', home: 'the App Home view' },
  'slack/board-ask-modal.ts': { modal: MODAL },
  'slack/ui/key-card.ts': { modal: MODAL },
  'slack/ui/render-form.ts': { modal: MODAL },
  'slack/ui/render-display.ts': {
    image: 'a card\'s hero_image, which the projection reads as part of the card',
    'spec.type': 'a chart type: DISPLAY_TYPES.charts',
  },
  'slack/table-presentation.ts': {
    'column.type': 'a present_table column kind, not a block',
    'v.optional(v.picklist([\'text\', \'number\']))': TOOL_INPUT,
  },
  'slack/ui/presentation-tools.ts': {
    'v.picklist([\'bar\', \'line\', \'area\', \'pie\'])': TOOL_INPUT,
    'v.picklist(FORM_FIELD_TYPES)': TOOL_INPUT,
    'input.type': TOOL_INPUT,
    'field.type': TOOL_INPUT,
  },
  'slack/ui/interaction-payload.ts': { 'element.type': 'a submitted control, read from Slack', '{ type }': 'a submitted control, read from Slack' },
  'slack/agent-apps/sender.ts': { '{ type }': 'an event from Slack, named in a log line' },
  'slack/message-text.ts': { '{ type }': 'a file\'s media type' },
  'slack/receipt-runner-wake.ts': { event_callback: 'a Slack event envelope' },
  'slack/whole-turn-intake.ts': {
    "v.literal('event_callback')": 'the incoming Events API envelope schema',
    "v.literal('message')": 'the incoming DM event schema',
    "v.literal('rich_text')": 'the incoming Slack composer block schema',
    "v.literal('rich_text_section')": 'the incoming Slack composer section schema',
    "v.literal('text')": 'the incoming Slack composer text schema',
  },
  'slack/web-conversation-client.ts': { message: 'the envelope Slack answers a stored message in, not content' },
  'slack/flue-dispatch.ts': { '': 'a provider error', 'parsed.error.type': 'a provider error' },
  'slack/file-delivery-completion.ts': { FILE_DELIVERY_SIGNAL_TYPE: SIGNAL },
  'slack/follow-up-fold.ts': { 'slack.message': SIGNAL },
  'slack/turn-jobs.ts': { 'slack.message': SIGNAL },
  'slack/attachment-context.ts': { 'slack.attachment_context': SIGNAL },
  'slack/attachment-model-context.ts': { text: MODEL_INPUT, input_file: MODEL_INPUT, document: MODEL_INPUT, base64: MODEL_INPUT },
  'slack/attachment-normalization.ts': { image: MODEL_INPUT },
  'slack/whole-turn-files.ts': { object: MODEL_INPUT, string: MODEL_INPUT, integer: MODEL_INPUT },
  'slack/agent-apps/slack-api.ts': { 'image/png': ICON },
  'slack/app-creation.ts': { 'image/png': ICON },
  'slack/clef-intent.ts': { choice: 'a question for the decision model', noul: 'a question for the decision model' },
};

function sourceFiles(directory = ''): string[] {
  return readdirSync(new URL(directory, SRC), { withFileTypes: true }).flatMap((entry) => (
    entry.isDirectory() ? sourceFiles(`${directory}${entry.name}/`) : entry.name.endsWith('.ts') ? [`${directory}${entry.name}`] : []
  ));
}

/**
 * Every `type` an object literal in the source is built with. A string in
 * either quote and each arm of a conditional is a literal; the shorthand and
 * any other expression is returned as written, so none goes unread.
 */
function builtTypes(source: string): { literals: string[]; computed: string[] } {
  const literals: string[] = [];
  const computed: string[] = [];
  const read = (node: ts.Expression): void => {
    if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isNonNullExpression(node)) {
      read(node.expression);
    } else if (ts.isStringLiteralLike(node)) {
      literals.push(node.text);
    } else if (ts.isConditionalExpression(node)) {
      read(node.whenTrue);
      read(node.whenFalse);
    } else {
      computed.push(node.getText().replace(/\s+/g, ' '));
    }
  };
  const visit = (node: ts.Node): void => {
    for (const property of ts.isObjectLiteralExpression(node) ? node.properties : []) {
      const name = property.name;
      if (!name || !(ts.isIdentifier(name) || ts.isStringLiteralLike(name)) || name.text !== 'type') continue;
      if (ts.isPropertyAssignment(property)) read(property.initializer);
      else computed.push('{ type }');
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile('emitter.ts', source, ts.ScriptTarget.Latest, true));
  return { literals, computed };
}

/** Chart types reach Slack through one computed `type`, so no emitter or fixture names each. */
const { charts: _charts, ...NAMED_TYPES } = DISPLAY_TYPES;
const LISTED = new Set<string>(Object.values(DISPLAY_TYPES).flat());
const NAMED = new Set<string>(Object.values(NAMED_TYPES).flat());

test('the scan reads a type however the object names it', () => {
  assert.deepEqual(builtTypes(`
    const a = { type: 'section' };
    const b = { type: "actions" };
    const c = { "type": \`context\` };
    const d = { type: wide ? 'table' : narrow ? ('data_table' as const) : kind };
    const e = { type };
    const f = { type: pick(kind) };
    interface NotBuilt { type: 'header' }
    function notBuilt(type: 'divider') { return type; }
  `), {
    literals: ['section', 'actions', 'context', 'table', 'data_table'],
    computed: ['kind', '{ type }', 'pick(kind)'],
  });
});

test('every block, element and chunk type Chickpea\'s Slack emitters name is one the web chat draws', () => {
  const emitters = sourceFiles().filter((file) => !(file in NOT_SLACK_MESSAGES))
    .map((file) => ({ file, ...builtTypes(readFileSync(new URL(file, SRC), 'utf8')) }))
    .filter(({ file, literals, computed }) => (
      file.startsWith('slack/') ? literals.length + computed.length > 0 : literals.some((literal) => MESSAGE_TYPES.has(literal))
    ));
  assert.ok(emitters.length >= 30, `found ${emitters.length} emitting files`);
  for (const required of ['slack/message-format.ts', 'slack/ui/render.ts', 'slack/ui/render-display.ts', 'slack/ui/render-form.ts',
    'slack/ui/render-interactive.ts', 'slack/table-presentation.ts', 'slack/agent-view-presentation.ts', 'slack/web-client-presenter.ts',
    'slack/usage-alerts.ts', 'management/receipts.ts', 'connections/connection-health.ts', 'routines/delivery.ts']) {
    assert.ok(emitters.some(({ file }) => file === required), `${required} is scanned`);
  }
  const seen = new Set<string>();
  const excused = new Set<string>();
  for (const { file, literals, computed } of emitters) {
    for (const form of [...literals, ...computed]) {
      if (literals.includes(form)) seen.add(form);
      if (literals.includes(form) && LISTED.has(form)) continue;
      assert.ok(
        NOT_IN_A_DM[file] && Object.hasOwn(NOT_IN_A_DM[file], form),
        `${file} builds an object with type \`${form}\`, which the web chat projection and renderer do not list. ` +
        'Add it to src/web-chat/display-model.ts and assets/admin-ui/slack-render.js, or to NOT_IN_A_DM with what it is.',
      );
      excused.add(`${file}: ${form}`);
    }
  }
  for (const type of NAMED) assert.ok(seen.has(type), `'${type}' is listed but no emitter names it`);
  for (const [file, forms] of Object.entries(NOT_IN_A_DM)) {
    for (const form of Object.keys(forms)) assert.ok(excused.has(`${file}: ${form}`), `NOT_IN_A_DM excuses \`${form}\` in ${file}, which no longer builds it`);
  }
});

test('the renderer lists exactly the types the projection lists', () => {
  assert.deepEqual(JSON.parse(JSON.stringify(loadSlackRenderer().TYPES)), DISPLAY_TYPES);
});

test('the golden fixtures hold every listed type', async () => {
  const recorded = JSON.stringify(Object.values(await webChatFixtures()));
  for (const type of NAMED) assert.ok(recorded.includes(`"type":"${type}"`), `no fixture holds a '${type}'`);
});
