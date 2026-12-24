import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';

import { CARD_URIS } from '../src/management/mcp-v5/cards.ts';
import * as reportCard from '../src/mcp-cards/report-card/model.ts';
import { plainText } from '../src/mcp-cards/first-answer.ts';
import type { Block, Row } from '../src/mcp-cards/card-model.ts';
import { cardHost, cardServer, type CardModelUnderTest } from './helpers/mcp-card-host.ts';
import { slackMember } from './helpers/slack-members.ts';
import { StubTestRuns } from './helpers/stub-test-runs.ts';

/**
 * show_test_report against Core's real MCP server, over a stub of the state
 * store's practice runs, and the report card it draws. The model sends its
 * verdicts and each run's token; Chickpea fills in the questions and answers
 * from the caller's own runs, and the answers reach only the card. The card
 * waits for nothing: it calls no tool, sends no message and tells the host's
 * model nothing, whatever the person opens.
 */

const REPORT_CARD: CardModelUnderTest<reportCard.View, reportCard.Action> = {
  ...reportCard,
  initial: reportCard.INITIAL,
  reads: new Set(),
};

const AGENT = 'agent_docs';
const OTHER = 'agent_other';
/** As the store keeps it: a `<` that could open a tag escaped for clients that render the answer. */
const LONG = 'Go to **Settings**, then Locations, and choose Add location.\n- Each one needs an address &lt;street>.\n- Then set stock levels.';
const SHORT = 'Return labels are billed at your carrier rate.';

async function world(t: TestContext, suffix: string, cards = true) {
  const runs = new StubTestRuns({ status: 'answered', failure: null, result: { reply: LONG, read: ['Notion'] } });
  const slack = { team: '' };
  const server = await cardServer(t, suffix, {
    modelReadiness: async () => async () => undefined,
    slackMember: async (id) => slackMember(id, slack.team),
    testRuns: runs,
  }, { cards });
  const { f, teamId, call, clock } = server;
  slack.team = teamId;
  runs.now = () => clock.now;
  await f.config.ensureWorkspaceInstallation({ workspaceId: teamId, transportMode: 'direct', botUserId: 'UBOT', runtimeContract: 'chickpea-v1' });
  for (const [id, name, handle] of [[AGENT, 'Docs Guide', 'docs-guide'], [OTHER, 'Other Helper', 'other']] as const) {
    await f.config.createAgent({
      id, name, instructions: '# Job\nAnswer docs questions.', enabled: true, lifecycle: 'active',
      creatorMembershipId: f.owner.membership.id, editPolicy: 'creator_and_admins', configurationGeneration: 1,
      model: 'local-stub/docs', skills: [], mcpServers: [], apiConnections: [], repositories: [],
      slackPresence: { requestedHandle: handle, normalizedHandle: handle, desiredState: 'active', health: 'healthy', avatar: { kind: 'generated', revision: 1, seed: handle } },
    } as never);
  }
  /** One practice question; its answer is the stub's outcome when it runs. */
  const practice = async (question: string, agentId = AGENT) => {
    const result = await call('practice_agent', { agentId, question });
    assert.equal(result.structuredContent?.status, 'answered', JSON.stringify(result.structuredContent));
    return result.structuredContent!.runToken as string;
  };
  return { ...server, runs, practice };
}

const rowsOf = (blocks: ReadonlyArray<Block>): Row[] => blocks.flatMap((block) => block.kind === 'rows' ? block.rows : []);

test('show_test_report reads only, links the report card, and lists an output schema', async (t) => {
  const { send } = await cardServer(t, 'report-listing', {}, { cards: true });
  const { tools } = (JSON.parse(await send('tools/list', {})) as { result: { tools: Array<Record<string, any>> } }).result;
  const listed = tools.find(({ name }) => name === 'show_test_report')!;
  assert.deepEqual(listed.annotations, { readOnlyHint: true, destructiveHint: false, openWorldHint: false }, 'it changes nothing');
  assert.equal(listed._meta.ui.resourceUri, CARD_URIS['report-card']);
  assert.equal(listed._meta['openai/outputTemplate'], CARD_URIS['report-card']);
  // A card session lists each card tool's output beside its refusal.
  assert.ok(listed.outputSchema?.anyOf?.[0]?.properties?.runs, 'an output schema, like its siblings');
  assert.deepEqual(Object.keys(listed.inputSchema.properties).sort(), ['agentId', 'changes', 'final', 'next', 'round', 'runs', 'summary']);
  assert.deepEqual(Object.keys(listed.inputSchema.properties.runs.items.properties).sort(), ['before', 'note', 'runToken', 'savedRunToken', 'verdict']);
  assert.deepEqual(Object.keys(listed.inputSchema.properties.changes.items.properties).sort(), ['effect', 'what', 'why']);
});

test('the report card pairs a draft answer with the actual saved answer to the same question', async (t) => {
  const w = await world(t, 'report-draft');
  const question = 'How do I add a warehouse?';
  const savedRunToken = await w.practice(question);
  const version = (await w.call('get_agent', { agentId: AGENT })).structuredContent!.version;
  w.runs.outcome = { status: 'answered', failure: null, result: { reply: 'Choose Add location.', read: [] } };
  const draft = await w.call('practice_agent', {
    agentId: AGENT, question, draft: { version, edits: [{ find: 'Answer docs questions.', replace: 'Give the first step.' }] },
  });
  const report = await w.call('show_test_report', {
    agentId: AGENT, runs: [{ runToken: draft.structuredContent!.runToken, savedRunToken, verdict: 'Shorter' }],
    summary: 'One private comparison',
  });
  assert.equal(report.isError, undefined, JSON.stringify(report));
  assert.doesNotMatch(JSON.stringify({ ...report, _meta: undefined }), /Go to|Choose Add location/);
  assert.equal(report.structuredContent!.runs[0].verdict, 'Shorter');
  assert.equal(report.structuredContent!.runs[0].question, 'Draft · ' + question);
  assert.deepEqual(report._meta?.['chickpea/answers'], [`Saved\n${LONG}\n\nDraft\nChoose Add location.`]);
});

for (const cut of [false, true]) test('different or incomplete lookup evidence is inconclusive, truncated=' + cut, async (t) => {
  const w = await world(t, 'report-drift-' + cut);
  const question = 'Has export shipped?';
  const outcome = (stage: string) => {
    w.runs.outcome = { status: 'answered', failure: null, result: { reply: stage, steps: [
      { kind: 'tool', tool: 'status', input: 'export', outcome: 'ok', result: { data: cut ? '…' : stage, truncated: cut, size: cut ? 1600 : stage.length } },
    ] } };
  };
  outcome('staging');
  const savedRunToken = await w.practice(question);
  outcome('production');
  const version = (await w.call('get_agent', { agentId: AGENT })).structuredContent!.version;
  const draft = await w.call('practice_agent', {
    agentId: AGENT, question, draft: { version, edits: [{ find: 'Answer docs questions.', replace: 'Verify deployment.' }] },
  });
  const report = await w.call('show_test_report', {
    agentId: AGENT, runs: [{ runToken: draft.structuredContent!.runToken, savedRunToken, verdict: 'Improved' }],
    summary: 'Comparison',
  });
  assert.equal(report.structuredContent!.runs[0].verdict, 'Inconclusive');
  assert.match(report.structuredContent!.runs[0].note, cut ? /missing/ : /different evidence/);
});

test('the report fills each question and answer from the caller\'s own runs, and only the card gets the answers', async (t) => {
  const w = await world(t, 'report-fills');
  const first = await w.practice('How do I add a second warehouse?');
  w.runs.outcome = { status: 'answered', failure: null, result: { reply: SHORT, read: [] } };
  const second = await w.practice('What does the returns label cost?\n\nAsk me again later.');
  const result = await w.call('show_test_report', {
    agentId: AGENT,
    runs: [
      { runToken: first, verdict: 'Too long', note: 'Right page, 14 lines.', before: 'Too long' },
      { runToken: second, verdict: 'Good' },
    ],
    summary: 'Right page 2 of 2 · Short enough 1 of 2',
    next: 'Shorten the answers, then ask both again.',
  });
  assert.equal(result.isError, undefined, JSON.stringify(result));
  assert.deepEqual(result.structuredContent, {
    agent: { agentId: AGENT, name: 'Docs Guide', handle: 'docs-guide', avatarUrl: result.structuredContent!.agent.avatarUrl },
    runs: [
      { question: 'How do I add a second warehouse?', verdict: 'Too long', note: 'Right page, 14 lines.', before: 'Too long' },
      { question: 'What does the returns label cost? Ask me again later.', verdict: 'Good' },
    ],
    summary: 'Right page 2 of 2 · Short enough 1 of 2',
    next: 'Shorten the answers, then ask both again.',
    nextStep: 'The card shows the person this report, and each answer when they open its row. Don\'t repeat it in your reply. It needs no press, so carry on.',
  }, 'the model gets its own verdicts back, never the answers again');
  assert.deepEqual(result._meta?.['chickpea/answers'], [LONG, SHORT], 'the answers, as the store kept them, for the card');
  assert.equal(result._meta?.['chickpea/tool'], 'show_test_report');
  const text = (result as { content: Array<{ text: string }> }).content.map(({ text }) => text).join('\n');
  assert.equal(text.includes('billed at your carrier rate'), false, 'nor in the text block');
  assert.equal(text.includes('The card above shows this'), false, 'no card-host stop text: the card waits for nothing');
});

test('a run of another Agent, or one still answering, is refused, naming which one', async (t) => {
  const w = await world(t, 'report-refusals');
  const mine = await w.practice('How do I add a second warehouse?');
  const others = await w.practice('Who are you?', OTHER);
  const report = (tokens: string[]) => w.call('show_test_report', {
    agentId: AGENT, runs: tokens.map((runToken) => ({ runToken, verdict: 'Good' })), summary: 'One round.',
  });
  const refusal = async (tokens: string[]) => (await report(tokens)).structuredContent!.error as Record<string, string>;

  const elsewhere = await refusal([others]);
  assert.deepEqual([elsewhere.code, elsewhere.message], ['invalid_input', 'The practice run for question 1 is of another Agent.']);

  const observe = w.runs.observe.bind(w.runs);
  w.runs.observe = async (query) => {
    const view = await observe(query);
    return view && query.runToken === mine ? { ...view, status: 'running', result: null } : view;
  };
  const going = await refusal([mine]);
  assert.deepEqual([going.code, going.message], ['in_progress', 'The practice run for question 1 is still answering.']);
  assert.match(going.nextStep!, new RegExp(`get_practice_run with runToken ${mine}`));
  w.runs.observe = observe;

  const twice = await refusal([mine, mine]);
  assert.equal(twice.code, 'invalid_input', 'each run once');
  const gone2 = await w.call('show_test_report', { agentId: 'agent_missing', runs: [{ runToken: mine, verdict: 'Good' }], summary: 'One round.' });
  assert.equal(gone2.structuredContent!.error.code, 'not_found');
});

test('the report reads runs as the caller only: another person\'s runToken is no run', async (t) => {
  const w = await world(t, 'report-own-runs');
  const mine = await w.practice('How do I add a second warehouse?');
  const asked: Array<{ organizationId: string; actorMembershipId: string }> = [];
  const observe = w.runs.observe.bind(w.runs);
  w.runs.observe = async (query: { organizationId: string; actorMembershipId: string; runToken: string }) => {
    asked.push({ organizationId: query.organizationId, actorMembershipId: query.actorMembershipId });
    return observe(query);
  };
  const report = () => w.call('show_test_report', { agentId: AGENT, runs: [{ runToken: mine, verdict: 'Good' }], summary: 'One round.' });
  assert.equal((await report()).structuredContent!.error, undefined);
  const { membership } = w.f.owner;
  assert.deepEqual(asked, [{ organizationId: membership.organizationId, actorMembershipId: membership.id }]);

  // The same token, once the run is someone else's: a row with none of its question or answer.
  w.runs.runs[0]!.request.run.actorMembershipId = 'membership_someone_else';
  const theirs = await report();
  assert.deepEqual(theirs.structuredContent!.runs, [{ question: '', verdict: 'Good', gone: true }]);
  assert.deepEqual(theirs._meta?.['chickpea/answers'], [null]);
  assert.equal(JSON.stringify(theirs).includes('second warehouse'), false);
  assert.equal(JSON.stringify(theirs).includes(LONG.slice(0, 20)), false);
});

// Defect caught: on staging (11-13) Codex wrote a first-round verdict of 43 characters and a next of 162, and the
// report was refused on length; the model's own words are cut to what the card shows instead.
test('a report a few characters over what the card shows is drawn, cut, not refused', async (t) => {
  const w = await world(t, 'report-long-words');
  const result = await w.call('practice_agent', { agentId: AGENT, question: 'How do I add a second warehouse?' });
  const longBefore = `round 1: fails, accurate and sourced but 129 words → round 2: ${'too long, '.repeat(8)}`;
  const longNext = `${'Tighten the length rule again, then ask all three questions once more. '.repeat(3)}`.trim();
  const report = await w.call('show_test_report', {
    agentId: AGENT,
    runs: [{ runToken: result.structuredContent!.runToken, verdict: 'Passes: accurate and sourced, in 49 words.', before: longBefore }],
    summary: 'All three pass.', next: longNext,
  });
  assert.notEqual(report.isError, true, JSON.stringify(report));
  const row = (report.structuredContent!.runs as { verdict: string; before?: string }[])[0]!;
  assert.equal(row.before!.length, 100, 'earlier verdicts get a longer line than a verdict');
  assert.ok(row.before!.endsWith('…'));
  assert.equal(row.verdict.length, 40);
  assert.ok((report.structuredContent!.next as string).length <= 160);
  assert.ok((report.structuredContent!.next as string).endsWith('…'));
});

// Defect caught: a cut that lands inside an emoji left half a surrogate pair, which a card draws as a broken glyph.
test('a cut that lands inside an emoji drops the whole emoji', async (t) => {
  const w = await world(t, 'report-emoji-cut');
  const result = await w.call('practice_agent', { agentId: AGENT, question: 'How do I add a second warehouse?' });
  const report = await w.call('show_test_report', {
    agentId: AGENT,
    // The emoji's first half is the 39th UTF-16 unit, the last one the cut keeps.
    runs: [{ runToken: result.structuredContent!.runToken, verdict: `${'a'.repeat(38)}\u{1F600} and more`, note: `${'b'.repeat(400)}` }],
    // The joiner between two emoji is the 199th unit: the cut keeps the first emoji and drops the joiner.
    summary: `${'c'.repeat(196)}\u{1F468}\u200D\u{1F469} ${'d'.repeat(60)}`,
  });
  assert.notEqual(report.isError, true, JSON.stringify(report));
  const row = (report.structuredContent!.runs as { verdict: string; note?: string }[])[0]!;
  assert.equal(row.verdict, `${'a'.repeat(38)}…`);
  assert.equal(row.note, `${'b'.repeat(159)}…`);
  const summary = report.structuredContent!.summary as string;
  assert.equal(summary, `${'c'.repeat(196)}\u{1F468}…`);
  assert.equal(summary.isWellFormed(), true);
  assert.equal(row.verdict.isWellFormed(), true);
});

test('a failed run draws as a row that says it did not finish', async (t) => {
  const w = await world(t, 'report-failed');
  w.runs.outcome = { status: 'failed', failure: 'deadline', result: {} };
  const result = await w.call('practice_agent', { agentId: AGENT, question: 'Which carriers work in Canada?' });
  const report = await w.call('show_test_report', {
    agentId: AGENT, runs: [{ runToken: result.structuredContent!.runToken, verdict: 'No answer' }], summary: 'It stopped.',
  });
  assert.deepEqual(report._meta?.['chickpea/answers'], [null]);
  const card = cardHost(REPORT_CARD, w.call, w.clock);
  await card.result(report);
  await card.press('toggle:0');
  assert.deepEqual(rowsOf(card.shown.blocks)[0]!.open, [{ kind: 'text', text: 'Docs Guide didn\'t finish answering this one.' }]);
});

test('the report card shows each question and verdict, opens a row to the answer in place, and waits for nothing', async (t) => {
  const w = await world(t, 'report-card');
  const first = await w.practice('How do I add a second warehouse?');
  w.runs.outcome = { status: 'answered', failure: null, result: { reply: SHORT, read: [] } };
  const second = await w.practice('What does the returns label cost?');
  const report = await w.call('show_test_report', {
    agentId: AGENT,
    runs: [{ runToken: first, verdict: 'Too long', note: 'Right page, 14 lines.', before: 'Good' }, { runToken: second, verdict: 'Good' }],
    summary: 'Right page 2 of 2 · Short enough 1 of 2',
    next: 'Next: shorten the answers, then ask both again.',
  });
  const card = cardHost(REPORT_CARD, w.call, w.clock);
  await card.result(report);
  const shown = card.shown;
  assert.equal(shown.title, 'Tested Docs Guide · 2 questions');
  assert.deepEqual(shown.subtitle, [{ text: '@docs-guide · Right page 2 of 2 · Short enough 1 of 2' }], 'the handle the person knows it by, first');
  assert.deepEqual(shown.buttons, [], 'nothing to press but the rows');
  assert.deepEqual(shown.blocks.at(-1), { kind: 'note', text: 'Next: shorten the answers, then ask both again.' }, 'one Next, however the model wrote it');
  assert.deepEqual(rowsOf(shown.blocks), [
    {
      icon: 'tile', tile: '1', title: 'How do I add a second warehouse?', chip: 'Too long', detail: 'was: Good',
      control: { label: 'Show answer', action: 'toggle:0', style: 'toggle', expanded: false },
    },
    {
      icon: 'tile', tile: '2', title: 'What does the returns label cost?', chip: 'Good',
      control: { label: 'Show answer', action: 'toggle:1', style: 'toggle', expanded: false },
    },
  ]);

  await card.press('toggle:0');
  const [opened, closed] = rowsOf(card.shown.blocks);
  assert.deepEqual(opened!.control, { label: 'Hide answer', action: 'toggle:0', style: 'toggle', expanded: true });
  assert.deepEqual(opened!.open, [
    { kind: 'exchange', ask: 'How do I add a second warehouse?', answer: plainText(LONG.replaceAll('&lt;', '<')), agent: 'Docs Guide', whole: true },
    { kind: 'note', text: 'Right page, 14 lines.' },
  ], 'the Agent\'s own words, whole, with the model\'s note under them');
  assert.match((opened!.open![0] as { answer: string }).answer, /address <street>/, 'the < the Agent wrote');
  assert.equal(closed!.open, undefined);
  await card.press('toggle:1');
  await card.press('toggle:0');
  assert.deepEqual(rowsOf(card.shown.blocks).map(({ open }) => open !== undefined), [false, true]);
  await card.press('toggle:7' as reportCard.Action);
  assert.deepEqual(rowsOf(card.shown.blocks).map(({ open }) => open !== undefined), [false, true], 'a row that isn\'t there opens nothing');

  assert.deepEqual(card.effects, [], 'no call, message, link or word to the host\'s model');
  assert.equal(card.widgetState, undefined, 'and nothing kept');
  const drawn = JSON.stringify(card.shown);
  for (const hidden of [first, second, 'runToken', 'practice_agent', 'Notion']) assert.equal(drawn.includes(hidden), false, `${hidden} drawn`);

  // A reopened chat draws from the result alone: the runs may be gone by then.
  w.runs.runs.length = 0;
  await card.reopen(report);
  assert.deepEqual(rowsOf(card.shown.blocks).map(({ title }) => title), ['How do I add a second warehouse?', 'What does the returns label cost?']);
  await card.press('toggle:1');
  assert.equal((rowsOf(card.shown.blocks)[1]!.open![0] as { answer: string }).answer, SHORT);
});

test('a host that drops the answers still draws every verdict, with its note on the row', async (t) => {
  const w = await world(t, 'report-no-answers');
  const first = await w.practice('How do I add a second warehouse?');
  const report = await w.call('show_test_report', {
    agentId: AGENT, runs: [{ runToken: first, verdict: 'Too long', note: 'Right page, 14 lines.', before: 'Good' }], summary: 'One round.',
  });
  const card = cardHost(REPORT_CARD, w.call, w.clock);
  await card.result({ structuredContent: report.structuredContent });
  assert.deepEqual(rowsOf(card.shown.blocks), [
    { icon: 'tile', tile: '1', title: 'How do I add a second warehouse?', chip: 'Too long', detail: 'was: Good · Right page, 14 lines.' },
  ]);
  await card.press('toggle:0');
  assert.equal(rowsOf(card.shown.blocks)[0]!.open, undefined, 'nothing to open');
  assert.equal(card.shown.title, 'Tested Docs Guide · 1 question');
});

test('the report card draws a refusal as its words, and a result of another shape as nothing', async (t) => {
  const w = await world(t, 'report-shapes');
  const card = cardHost(REPORT_CARD, w.call, w.clock);
  const others = await w.practice('Who are you?', OTHER);
  await card.result(await w.call('show_test_report', { agentId: AGENT, runs: [{ runToken: others, verdict: 'Good' }], summary: 'x' }));
  assert.equal(card.shown.title, 'The practice run for question 1 is of another Agent.');
  const odd = cardHost(REPORT_CARD, w.call, w.clock);
  await odd.result({ structuredContent: { agent: { name: 'Docs Guide' }, runs: [{ question: 'Q', verdict: 7 }], summary: 's' } });
  assert.equal(odd.shown.title, 'Nothing to show here.');
});

// Review finding 3: the playbook always sends before, so a one-round job's verdict would show beside itself.
test('a row shows "was:" only when the first round\'s verdict differs, ignoring case and spacing', () => {
  const report = (runs: Array<{ verdict: string; before?: string; note?: string }>) => ({
    structuredContent: {
      agent: { agentId: AGENT, name: 'Docs Guide' },
      runs: runs.map((run, index) => ({ question: `Question ${index + 1}?`, ...run })),
      summary: 'One round.',
      nextStep: 'Carry on.',
    },
  });
  const runs = [
    { verdict: 'passes', before: 'passes' },
    { verdict: 'Passes', before: '  PASSES ' },
    { verdict: 'passes', before: '   ' },
    { verdict: 'passes', before: ' fails ', note: 'Two lines.' },
    { verdict: 'fails' },
  ];
  const details = (result: ReturnType<typeof report> & { _meta?: Record<string, unknown> }) => {
    const { state } = reportCard.step(reportCard.INITIAL, { type: 'result', result, now: 0 });
    return rowsOf(reportCard.present(state).blocks).map(({ detail }) => detail);
  };
  const answers = { 'chickpea/answers': runs.map(() => 'An answer.') };
  assert.deepEqual(details({ ...report(runs), _meta: answers }), [undefined, undefined, undefined, 'was: fails', undefined],
    'rows that open: the first round shows only when it changed, trimmed');
  assert.deepEqual(details(report(runs)), [undefined, undefined, undefined, 'was: fails · Two lines.', undefined],
    'rows with no answers to open: the same, beside the note');
});

// The Codex validation, 11-14: five rows read "Round 1: passes" under a "passes" chip.
test('a round\'s trail shows only when it holds a verdict other than the one now', () => {
  const report = (runs: Array<{ verdict: string; before?: string }>) => ({
    structuredContent: {
      agent: { agentId: AGENT, name: 'Docs Guide' },
      runs: runs.map((run, index) => ({ question: `Question ${index + 1}?`, ...run })),
      summary: '5 of 6 pass.',
      round: 2,
      nextStep: 'Carry on.',
    },
  });
  const runs = [
    { verdict: 'passes', before: 'Round 1: passes' },
    { verdict: 'passes', before: 'round 1: passes, round 2: passes' },
    { verdict: 'passes content and sources', before: 'Round 1: passes content and sources' },
    { verdict: 'passes', before: 'Round 1: fails' },
    { verdict: 'passes', before: 'round 1: too long → passes after change 2' },
    { verdict: 'fails', before: 'round 1: passes' },
  ];
  const { state } = reportCard.step(reportCard.INITIAL, { type: 'result', result: report(runs), now: 0 });
  assert.deepEqual(rowsOf(reportCard.present(state).blocks).map(({ detail }) => detail), [
    undefined,
    undefined,
    undefined,
    'Round 1: fails',
    'round 1: too long → passes after change 2',
    'round 1: passes',
  ]);
});

// Review of PR 818: a trail whose words all sat in the verdict was hidden, so "not good" hid "was: good".
test('an earlier verdict shows when the verdict now only adds to its words, or differs by a number or a sign', () => {
  const details = (round: number | undefined, runs: Array<{ verdict: string; before: string }>) => {
    const result = {
      structuredContent: {
        agent: { agentId: AGENT, name: 'Docs Guide' },
        runs: runs.map((run, index) => ({ question: `Question ${index + 1}?`, ...run })),
        summary: 'Mixed.',
        ...round === undefined ? {} : { round },
        nextStep: 'Carry on.',
      },
    };
    const { state } = reportCard.step(reportCard.INITIAL, { type: 'result', result, now: 0 });
    return rowsOf(reportCard.present(state).blocks).map(({ detail }) => detail);
  };
  assert.deepEqual(details(undefined, [
    { verdict: 'Not good', before: 'Good' },
    { verdict: '2 of 3', before: '1 of 3' },
    { verdict: '✅', before: '❌' },
    { verdict: 'Good', before: 'good.' },
  ]), ['was: Good', 'was: 1 of 3', 'was: ❌', undefined], 'a report without rounds');
  assert.deepEqual(details(3, [
    { verdict: 'passes with caveats', before: 'round 1: passes' },
    { verdict: 'passes after change 2', before: 'round 1: passes after change 1' },
    { verdict: "can't be checked in practice", before: 'Round 1: can’t be checked in practice; round 2: can\'t be checked in practice.' },
    { verdict: 'passes', before: 'round 1: passes → passes' },
    { verdict: 'passes', before: 'round 1: passes, round 2: fails' },
  ]), ['round 1: passes', 'round 1: passes after change 1', undefined, undefined, 'round 1: passes, round 2: fails'], 'a report with rounds');
});

const CHANGE_ONE ={ what: 'Give conditional checks before a fix', why: 'The answer assumed a cause the question never gave.' };

test('a report mid-loop says its round, lists the changes so far above the questions, and opens a change to its reason', async (t) => {
  const w = await world(t, 'report-mid-loop');
  const first = await w.practice('How do I add a second warehouse?');
  w.runs.outcome = { status: 'answered', failure: null, result: { reply: SHORT, read: [] } };
  const second = await w.practice('What does the returns label cost?');
  const report = await w.call('show_test_report', {
    agentId: AGENT,
    runs: [
      { runToken: first, verdict: 'passes', before: 'passes' },
      { runToken: second, verdict: 'fails', note: 'Assumes a cause.', before: 'round 1: too long' },
    ],
    summary: '1 of 2 pass so far',
    next: 'Ask question 2 again.',
    round: 2,
    changes: [CHANGE_ONE],
  });
  assert.equal(report.structuredContent!.round, 2);
  assert.deepEqual(report.structuredContent!.changes, [CHANGE_ONE], 'the reason goes back in the result');
  assert.equal(report.structuredContent!.final, undefined);

  const card = cardHost(REPORT_CARD, w.call, w.clock);
  await card.result(report);
  assert.equal(card.shown.title, 'Testing Docs Guide · round 2');
  assert.deepEqual(card.shown.subtitle, [{ text: '@docs-guide · 1 of 2 pass so far · 1 change saved' }]);
  assert.deepEqual(card.shown.blocks, [
    { kind: 'section', label: 'Changes so far' },
    { kind: 'rows', rows: [{
      icon: 'tile', tile: '1', title: 'Give conditional checks before a fix',
      control: { label: 'Show why', action: 'why:0', style: 'toggle', expanded: false },
    }] },
    { kind: 'section', label: 'Questions' },
    { kind: 'rows', rows: [
      {
        icon: 'tile', tile: '1', title: 'How do I add a second warehouse?', chip: 'passes',
        control: { label: 'Show answer', action: 'toggle:0', style: 'toggle', expanded: false },
      },
      {
        icon: 'tile', tile: '2', title: 'What does the returns label cost?', chip: 'fails', detail: 'round 1: too long',
        control: { label: 'Show answer', action: 'toggle:1', style: 'toggle', expanded: false },
      },
    ] },
    { kind: 'note', text: 'Next: Ask question 2 again.' },
  ], 'a round\'s earlier verdicts show as the model wrote them, never as "was:"');

  await card.press('why:0');
  const [change] = rowsOf(card.shown.blocks);
  assert.deepEqual(change!.control, { label: 'Hide why', action: 'why:0', style: 'toggle', expanded: true });
  assert.deepEqual(change!.open, [{ kind: 'text', text: CHANGE_ONE.why }]);
  assert.deepEqual(rowsOf(card.shown.blocks).slice(1).map(({ open }) => open), [undefined, undefined], 'no question opened with it');
  await card.press('why:3' as reportCard.Action);
  await card.press('why:0');
  assert.equal(rowsOf(card.shown.blocks)[0]!.open, undefined);
  assert.deepEqual(card.effects, [], 'nothing to the host or its model');
});

test('the last report, sent with final, reads Tested with its rounds, and lists the changes after the questions', async (t) => {
  const w = await world(t, 'report-final');
  const first = await w.practice('How do I add a second warehouse?');
  const changes = [CHANGE_ONE, { what: 'Keep troubleshooting answers to 85 words', why: 'Question 1 ran long.', effect: 'question 1: too long → passes' }];
  const report = (extra: Record<string, unknown>) => w.call('show_test_report', {
    agentId: AGENT,
    runs: [{ runToken: first, verdict: 'passes', before: 'round 1: too long → round 2: passes' }],
    summary: '1 of 1 pass',
    ...extra,
  });
  const card = cardHost(REPORT_CARD, w.call, w.clock);
  await card.result(await report({ round: 3, changes, final: true }));
  assert.equal(card.shown.title, 'Tested Docs Guide · 1 question · 3 rounds');
  assert.deepEqual(card.shown.subtitle, [{ text: '@docs-guide · 1 of 1 pass · 2 changes saved' }]);
  assert.deepEqual(card.shown.blocks.map((block) => block.kind === 'section' ? block.label : block.kind),
    ['Questions', 'rows', 'What changed, in order', 'rows']);
  assert.deepEqual(rowsOf(card.shown.blocks).map(({ title, detail }) => [title, detail]), [
    ['How do I add a second warehouse?', 'round 1: too long → round 2: passes'],
    ['Give conditional checks before a fix', undefined],
    ['Keep troubleshooting answers to 85 words', 'question 1: too long → passes'],
  ], 'each question with its trail, then each change with what it did');

  const titles = async (extra: Record<string, unknown>) => {
    const again = cardHost(REPORT_CARD, w.call, w.clock);
    await again.result(await report(extra));
    return again.shown.title;
  };
  assert.equal(await titles({ round: 3, changes }), 'Testing Docs Guide · round 3', 'without final it is still testing');
  assert.equal(await titles({ round: 1, final: true }), 'Tested Docs Guide · 1 question · 1 round');
  assert.equal(await titles({ final: true }), 'Tested Docs Guide · 1 question', 'a single check has no rounds');
  assert.equal(await titles({ round: 1, final: false }), 'Testing Docs Guide · round 1');
});

test('a run past its hour draws its row without the question or answer, and the result says which', async (t) => {
  const w = await world(t, 'report-gone');
  const old = await w.practice('How do I add a second warehouse?');
  w.clock.now += 61 * 60_000;
  w.runs.outcome = { status: 'answered', failure: null, result: { reply: SHORT, read: [] } };
  const fresh = await w.practice('What does the returns label cost?');
  const report = await w.call('show_test_report', {
    agentId: AGENT,
    runs: [{ runToken: old, verdict: 'passes', note: 'Right page.' }, { runToken: fresh, verdict: 'fails' }],
    summary: '1 of 2 pass so far',
    round: 2,
  });
  assert.notEqual(report.isError, true, JSON.stringify(report));
  assert.deepEqual(report.structuredContent!.runs, [
    { question: '', verdict: 'passes', note: 'Right page.', gone: true },
    { question: 'What does the returns label cost?', verdict: 'fails' },
  ]);
  assert.deepEqual(report._meta?.['chickpea/answers'], [null, SHORT]);
  assert.match(report.structuredContent!.nextStep as string,
    /The practice run for question 1 can no longer be read, so the card shows its row without the question or answer\. Practice runs can be read for an hour after they end\.$/);

  const card = cardHost(REPORT_CARD, w.call, w.clock);
  await card.result(report);
  const [gone, kept] = rowsOf(card.shown.blocks);
  assert.deepEqual(gone, { icon: 'tile', tile: '1', title: 'A question asked over an hour ago', chip: 'passes', detail: 'Right page.' },
    'nothing to open: its answer is gone');
  assert.equal(kept!.control?.action, 'toggle:1');
  await card.press('toggle:0');
  assert.equal(rowsOf(card.shown.blocks)[0]!.open, undefined);
  await card.press('toggle:1');
  assert.equal((rowsOf(card.shown.blocks)[1]!.open![0] as { answer: string }).answer, SHORT);
});

test('a client without cards hears one line a round, and lists the results with the last report', async (t) => {
  const plain = await world(t, 'report-plain', false);
  const runs = [{ runToken: await plain.practice('What does the returns label cost?'), verdict: 'passes' }];
  const step = async (extra: Record<string, unknown>) =>
    (await plain.call('show_test_report', { agentId: AGENT, runs, summary: '1 of 1 pass', ...extra })).structuredContent!.nextStep;
  assert.equal(await step({ round: 1 }),
    'This client draws no card, so tell the person this round in one line. With the last report, sent with final, give the results: each question with your verdict and note.');
  const list = 'This client draws no card, so give the person the results in your reply: each question with your verdict and note.';
  assert.equal(await step({ round: 2, final: true }), list);
  assert.equal(await step({}), list, 'a single check is its own last report');
});

test('each change is cut to what the card shows, like a note; twenty draw and more are refused', async (t) => {
  const w = await world(t, 'report-change-cut');
  const run = await w.practice('How do I add a second warehouse?');
  const long = (word: string) => `${word} `.repeat(Math.floor(390 / (word.length + 1))).trim();
  const report = await w.call('show_test_report', {
    agentId: AGENT, runs: [{ runToken: run, verdict: 'passes' }], summary: 'All pass.', round: 2,
    changes: [{ what: long('what'), why: long('why'), effect: long('effect') }],
  });
  const [change] = report.structuredContent!.changes as Array<{ what: string; why: string; effect: string }>;
  assert.deepEqual([change!.what.length, change!.why.length, change!.effect.length], [160, 160, 100]);
  assert.ok([change!.what, change!.why, change!.effect].every((text) => text.endsWith('…')));
  // A loop of one change a round reaches round 20 without the report refusing it.
  const twenty = await w.call('show_test_report', {
    agentId: AGENT, runs: [{ runToken: run, verdict: 'passes' }], summary: 'All pass.', round: 20,
    changes: Array.from({ length: 20 }, () => CHANGE_ONE),
  });
  assert.equal((twenty.structuredContent!.changes as unknown[]).length, 20);
  const more = await w.call('show_test_report', {
    agentId: AGENT, runs: [{ runToken: run, verdict: 'passes' }], summary: 'All pass.', round: 20,
    changes: Array.from({ length: 21 }, () => CHANGE_ONE),
  });
  assert.equal(more.structuredContent!.error.code, 'invalid_input');
});
