import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  appendSlackReplyFooter,
  renderSlackMessage,
} from '../src/slack/message-format.ts';
import {
  appendSlackTableToRenderedMessage,
  createSlackPresentTableTool,
  parseSlackTablePresentation,
  parseSlackTablePresentations,
  renderSlackTablePresentation,
  SLACK_PRESENT_TABLE_INSTRUCTION,
  type SlackTablePresentation,
  type SlackTablePresentationPart,
} from '../src/slack/table-presentation.ts';

const staticPayrollTable: SlackTablePresentation = {
  caption: 'Relocation bonus allocation for the next Canadian pay run',
  presentation: 'static',
  columns: [
    { header: 'Component', wrap: true },
    { header: 'Amount (CAD)', type: 'number', align: 'right', wrap: false },
  ],
  rows: [
    ['Taxable', 9_350],
    ['Non-taxable', 650],
    ['Employer tax', 420],
    ['Benefits adjustment', 80],
    ['Gross addition', 10_500],
    ['Net one-time earning', 9_920],
    ['Total', 10_000],
  ],
  rowHeaderIndex: 0,
};

test('a static verified result renders visible numeric values as Slack text cells', () => {
  const rendered = renderSlackTablePresentation(staticPayrollTable);

  assert.equal(rendered.kind, 'table');
  assert.deepEqual(rendered.block, {
    type: 'table',
    column_settings: [
      { align: 'left', is_wrapped: true },
      { align: 'right', is_wrapped: false },
    ],
    rows: [
      [
        { type: 'raw_text', text: 'Component' },
        { type: 'raw_text', text: 'Amount (CAD)' },
      ],
      [
        { type: 'raw_text', text: 'Taxable' },
        { type: 'raw_text', text: '9350' },
      ],
      [
        { type: 'raw_text', text: 'Non-taxable' },
        { type: 'raw_text', text: '650' },
      ],
      [
        { type: 'raw_text', text: 'Employer tax' },
        { type: 'raw_text', text: '420' },
      ],
      [
        { type: 'raw_text', text: 'Benefits adjustment' },
        { type: 'raw_text', text: '80' },
      ],
      [
        { type: 'raw_text', text: 'Gross addition' },
        { type: 'raw_text', text: '10500' },
      ],
      [
        { type: 'raw_text', text: 'Net one-time earning' },
        { type: 'raw_text', text: '9920' },
      ],
      [
        { type: 'raw_text', text: 'Total' },
        { type: 'raw_text', text: '10000' },
      ],
    ],
  });
  assert.match(rendered.fallbackMarkdown, /\| Taxable \| 9350 \|/);
  assert.match(rendered.fallbackText, /Component: Total \| Amount \(CAD\): 10000/);
});

test('an explorable synthesized queue renders as an accessible data table', () => {
  const input: SlackTablePresentation = {
    caption: 'Open support queue ordered by customer impact',
    presentation: 'explore',
    columns: [
      { header: 'Ticket' },
      { header: 'Account' },
      { header: 'Age (hours)', type: 'number' },
      { header: 'Affected users', type: 'number' },
    ],
    rows: Array.from({ length: 60 }, (_, index) => [
      `SUP-${String(index + 1).padStart(3, '0')}`,
      `Synthetic account ${index + 1}`,
      (index * 7) % 96,
      10 + ((index * 19) % 900),
    ]),
    pageSize: 15,
    rowHeaderIndex: 0,
  };

  const rendered = renderSlackTablePresentation(input);

  assert.equal(rendered.kind, 'data_table');
  assert.equal(rendered.block.type, 'data_table');
  if (rendered.block.type !== 'data_table') assert.fail('expected data_table');
  assert.equal(rendered.block.caption, input.caption);
  assert.equal(rendered.block.page_size, 15);
  assert.equal(rendered.block.row_header_column_index, 0);
  assert.equal(rendered.block.rows.length, 61);
  assert.deepEqual(rendered.block.rows[1]?.[2], {
    type: 'raw_number', value: 0, text: '0',
  });
});

test('a static table automatically promotes to data_table only when Slack table limits require it', () => {
  const manyRows = renderSlackTablePresentation({
    caption: 'Synthetic inventory snapshot',
    presentation: 'static',
    columns: [{ header: 'SKU' }, { header: 'Units', type: 'number' }],
    rows: Array.from({ length: 100 }, (_, index) => [`SKU-${index + 1}`, index]),
  });
  assert.equal(manyRows.kind, 'data_table', 'header plus 100 rows exceeds table block row limit');

  const manyCharacters = renderSlackTablePresentation({
    caption: 'Synthetic notes snapshot',
    presentation: 'static',
    columns: [{ header: 'Item' }, { header: 'Note', wrap: true }],
    rows: Array.from({ length: 12 }, (_, index) => [
      `Item ${index + 1}`,
      `${index}:`.padEnd(900, 'x'),
    ]),
  });
  assert.equal(manyCharacters.kind, 'data_table', 'table cell text exceeds 10k static limit');
});

test('table validation rejects ragged rows, fake numerics, and Slack cap violations', () => {
  assert.throws(() => parseSlackTablePresentation({
    caption: 'One status record',
    presentation: 'static',
    columns: [{ header: 'Launch' }, { header: 'Owner' }, { header: 'Status' }],
    rows: [['Tuesday', 'Mira', 'On track']],
  }), /single record should be answered with prose or bullets/);

  assert.throws(() => parseSlackTablePresentation({
    caption: 'Three plan comparison',
    presentation: 'static',
    columns: [{ header: 'Plan' }, { header: 'Price' }],
    rows: [['Starter', '$12'], ['Team', '$29'], ['Scale', '$79']],
  }), /compact Markdown table/);

  assert.throws(() => parseSlackTablePresentation({
    ...staticPayrollTable,
    rows: [['Taxable', 9_350], ['Broken']],
  }), /same number of cells/);

  assert.throws(() => parseSlackTablePresentation({
    ...staticPayrollTable,
    rows: [['Taxable', 'CA$9350'], ...staticPayrollTable.rows.slice(1)],
  }), /numeric Slack table column/);

  const normalizedNumerics = parseSlackTablePresentation({
    ...staticPayrollTable,
    rows: staticPayrollTable.rows.map(([label, amount]) => [label, String(amount)]),
  });
  assert.equal(typeof normalizedNumerics.rows[0]?.[1], 'number');
  assert.equal(normalizedNumerics.rows[0]?.[1], 9_350);

  assert.throws(() => parseSlackTablePresentation({
    caption: 'Too wide',
    presentation: 'static',
    columns: Array.from({ length: 21 }, (_, index) => ({ header: `C${index}` })),
    rows: [Array.from({ length: 21 }, () => 'x')],
  }), /invalid/);

  assert.throws(() => parseSlackTablePresentation({
    caption: 'Too tall',
    presentation: 'explore',
    columns: [{ header: 'ID' }],
    rows: Array.from({ length: 201 }, (_, index) => [`R${index}`]),
  }), /invalid/);

  assert.throws(() => parseSlackTablePresentation({
    caption: 'Too much text',
    presentation: 'explore',
    columns: [{ header: 'ID' }, { header: 'Text' }],
    rows: Array.from({ length: 21 }, (_, index) => [
      `R${index}`,
      'x'.repeat(1_000),
    ]),
  }), /20,000-character/);
});

test('table cells redact credentials and provide readable notification fallback', () => {
  const parsed = parseSlackTablePresentation({
    caption: 'Credential scan',
    presentation: 'static',
    columns: [{ header: 'Finding' }, { header: 'Value' }],
    rows: [
      ['Leaked key', 'OPENAI_API_KEY=sk-proj-abcdefghijklmnopqrstuvwxyz123456'],
      ['Ordinary setting', 'enabled'],
      ['Synthetic setting 2', 'enabled'],
      ['Synthetic setting 3', 'enabled'],
      ['Synthetic setting 4', 'enabled'],
      ['Synthetic setting 5', 'enabled'],
      ['Synthetic setting 6', 'enabled'],
    ],
  });
  const table = renderSlackTablePresentation(parsed);
  const content = appendSlackTableToRenderedMessage(
    renderSlackMessage('One credential-shaped value was removed.', 'markdown'),
    'One credential-shaped value was removed.',
    table,
  );
  const rendered = appendSlackReplyFooter(content, {
    agentName: 'Sprout',
    agentId: 'agent_default',
  });

  assert.match(JSON.stringify(rendered.blocks), /credential redacted/);
  assert.doesNotMatch(JSON.stringify(rendered), /sk-proj-/);
  assert.match(rendered.text, /Finding: Leaked key \| Value: \[credential redacted\]/);
  assert.equal(rendered.blocks?.at(-1)?.type, 'context');
  assert.equal(rendered.blocks?.at(-2)?.type, 'table');
});

test('present_table records exactly one normalized table and then locks', () => {
  const recorded: Array<SlackTablePresentationPart | SlackTablePresentationPart[]> = [];
  const tool = createSlackPresentTableTool((presentation) => recorded.push(presentation));

  assert.deepEqual(tool.run({ data: staticPayrollTable, toolCallId: 't1' }), {
    output: 'Table recorded. Finish with one or two sentences of takeaway; do not name the rows again.',
  });
  assert.deepEqual(recorded, [staticPayrollTable]);
  assert.throws(() => tool.run({ data: staticPayrollTable, toolCallId: 't2' }), /Only one native Slack table/);
});

test('where a result makes several posts, present_table records one table a post, and writes every post\'s each time', () => {
  const recorded: Array<SlackTablePresentationPart | SlackTablePresentationPart[]> = [];
  const rules = { admit: () => {}, note: () => {} };
  const tool = createSlackPresentTableTool((presentation) => recorded.push(presentation), rules);
  assert.deepEqual(tool.run({ data: staticPayrollTable, toolCallId: 't1' }), {
    output: 'Table recorded. Finish with one or two sentences of takeaway; do not name the rows again.',
  });
  assert.match(tool.run({ data: { ...staticPayrollTable, post: 2 }, toolCallId: 't2' }).output, /^Table recorded under post 2\. In that post's text/);
  assert.throws(() => tool.run({ data: { ...staticPayrollTable, post: 2 }, toolCallId: 't3' }), /one native Slack table may be presented in each post/);
  assert.throws(() => tool.run({ data: staticPayrollTable, toolCallId: 't4' }), /one native Slack table may be presented in an answer/);
  assert.deepEqual(recorded, [staticPayrollTable, [staticPayrollTable, { ...staticPayrollTable, post: 2 }]],
    "a first post's table alone is the one a one-post run writes; once a later post has one, each write is the run's list");
  // Flue keeps a data part's latest write.
  const data = [recorded.at(-1)];
  assert.deepEqual(parseSlackTablePresentations(data), [staticPayrollTable]);
  assert.deepEqual(parseSlackTablePresentations(data, 2), [staticPayrollTable]);
  assert.deepEqual(parseSlackTablePresentations(data, 3), []);
  assert.ok(!('post' in createSlackPresentTableTool(() => {}).input.entries), "a reply's table takes no post");
  assert.throws(() => parseSlackTablePresentation({ ...staticPayrollTable, post: 2 }), /invalid/,
    'the strict table an older reader parses refuses a later post\'s');

  const writes: Array<SlackTablePresentationPart | SlackTablePresentationPart[]> = [];
  const later = createSlackPresentTableTool((presentation) => writes.push(presentation), rules,
    () => [{ toolCallId: 'earlier', part: { ...staticPayrollTable, post: 3 } }]);
  assert.throws(() => later.run({ data: { ...staticPayrollTable, post: 3 }, toolCallId: 't5' }), /each post/,
    'a table an earlier model turn recorded still holds its post');
  later.run({ data: staticPayrollTable, toolCallId: 't6' });
  assert.deepEqual(writes, [[{ ...staticPayrollTable, post: 3 }, staticPayrollTable]], 'and stays in the write');

  // Flue passes a provider's tool call ids through, and some repeat one in a later model turn.
  const repeated: Array<SlackTablePresentationPart | SlackTablePresentationPart[]> = [];
  const sameId = createSlackPresentTableTool((presentation) => repeated.push(presentation), rules,
    () => [{ toolCallId: 'call_0', part: staticPayrollTable }]);
  sameId.run({ data: { ...staticPayrollTable, post: 2 }, toolCallId: 'call_0' });
  assert.deepEqual(repeated, [[staticPayrollTable, { ...staticPayrollTable, post: 2 }]],
    "a call that repeats an earlier turn's id still writes its own post's table");
});

test('selection guidance explicitly covers no table, Markdown, static, explore, and artifacts', () => {
  assert.match(SLACK_PRESENT_TABLE_INSTRUCTION, /prose or bullets instead of a table/);
  assert.match(SLACK_PRESENT_TABLE_INSTRUCTION, /Markdown table/);
  assert.match(SLACK_PRESENT_TABLE_INSTRUCTION, /Choose static/);
  assert.match(SLACK_PRESENT_TABLE_INSTRUCTION, /Choose explore/);
  assert.match(SLACK_PRESENT_TABLE_INSTRUCTION, /artifact/);
});
