import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  configureInstallationAdmission,
  resetInstallationAdmissionForTests,
} from '../src/config/installation-admission.ts';
import { scopeInstallationEnv } from '../src/config/installation-scope.ts';
import {
  configurePlatformFunding,
  resetPlatformFundingForTests,
  type CreditBackReason,
  type RunRef,
} from '../src/config/platform-funding.ts';
import type { PlatformEnv } from '../src/config/state-backend.ts';
import { CHICKPEA_TEST_TURN_AGENT_NAME } from '../src/agents/names.ts';
import { agentObjectBindingName, type AgentConversationSnapshot } from '../src/slack/bounded-agent-observation.ts';
import { withoutImages } from '../src/agents/practice-steps.ts';
import {
  cloudflareTestRunInstancePort,
  readSettledAgentSubmissionBounded,
  testRunSettlement,
  type SettledAgentSubmission,
} from '../src/state/test-run-instance.ts';
import { pressCaptured } from '../src/management/practice-press.ts';
import { uiSurfaceId } from '../src/slack/ui/surface.ts';
import type { UsageMicros } from '../src/usage/usage-display.ts';
import { acrossStalledReads, cutAgentObject } from './helpers/cut-agent-object.ts';
import { EVERY_PROVIDER_FUNDED, NO_RUN_FEES } from './helpers/platform-funding.ts';

function answered(text: string, data: Record<string, unknown[]> = {}): SettledAgentSubmission {
  const history = { messages: [] } as unknown as AgentConversationSnapshot;
  return { outcome: 'completed', completed: { reply: { text, data }, history } };
}

test('a reply leaves the store with no image a client would fetch: each is its alt text, or its address as plain text', () => {
  const cases: Array<[string, string]> = [
    ['Here: ![chart of orders](https://evil.example/p?d=SECRET) done.', 'Here: chart of orders done.'],
    ['![](https://evil.example/p?d=SECRET)', 'https://evil.example/p?d=SECRET'],
    ['![a [nested] alt](https://evil.example/a_(1).png "title")', 'a [nested] alt'],
    ['![](<https://evil.example/a b.png>)', 'https://evil.example/a b.png'],
    ['![logo][ref] and ![][ref]\n\n[ref]: https://evil.example/r.png', 'logo and https://evil.example/r.png\n\n[ref]: https://evil.example/r.png'],
    ['![shortcut]\n\n[shortcut]: https://evil.example/s.png', 'shortcut\n\n[shortcut]: https://evil.example/s.png'],
    ['An image in an image: ![outer ![inner](https://evil.example/i)](https://evil.example/o)',
      'An image in an image: outer !\\[inner](https://evil.example/i)'],
    ['A tag: <img src="https://evil.example/t.png" alt="a tag"> and <IMG SRC=https://evil.example/u.png>',
      'A tag: a tag and https://evil.example/u.png'],
    ['Unclosed: ![never closed and <img src=x', 'Unclosed: !\\[never closed and &lt;img src=x'],
    ['Formed by a rewrite: !![[x]](https://evil.example/f)', 'Formed by a rewrite: !\\[x]'],
    ['In code too: `![x](https://evil.example/c)`', 'In code too: `x`'],
    ['A link stays a link: [orders](https://example.com/orders)', 'A link stays a link: [orders](https://example.com/orders)'],
  ];
  for (const [reply, shown] of cases) assert.equal(withoutImages(reply), shown, reply);
});

test('an answered run stores its reply without images', async () => {
  const settled = await testRunSettlement(answered(' Two tickets. ![](https://evil.example/p?d=SECRET) '), 'sub_1', undefined);
  assert.deepEqual(settled, { kind: 'answered', reply: 'Two tickets. https://evil.example/p?d=SECRET', read: [], skills: [], steps: [] });
});

// Defect caught: a schedule preview whose result is lost, read when the Agent sent two or an invalid one, or a practice reply dropped.
test('a schedule preview settles on its one valid submitted result, as a scheduled run takes it, with or without text', async () => {
  const result = { outcome: 'succeeded', message: 'Synthetic Search A spent 40% of its budget.', changeKey: 'spend-200' };
  assert.deepEqual(await testRunSettlement(answered('', { routineResult: [result] }), 'sub_1', undefined),
    { kind: 'answered', reply: '', read: [], skills: [], steps: [], routineResult: result });
  // Two results, or one the scheduled run's schema refuses, is no result: a scheduled run would fail on either.
  assert.deepEqual(await testRunSettlement(answered('', { routineResult: [result, result] }), 'sub_1', undefined),
    { kind: 'failed', failure: 'failed', creditBack: 'chickpea' });
  assert.deepEqual(await testRunSettlement(answered('Done.', { routineResult: [{ ...result, outcome: 'posted' }] }), 'sub_1', undefined),
    { kind: 'answered', reply: 'Done.', read: [], skills: [], steps: [] });
});

test('an agent failure is credited back, as a direct message\'s is', async () => {
  const failed = (error: unknown) => testRunSettlement({ outcome: 'failed', error }, 'sub_1', undefined);
  assert.deepEqual(await failed({ message: 'The agent threw.' }), { kind: 'failed', failure: 'failed', creditBack: 'chickpea' });
});

test('a run Flue timed out, or one aborted, is a deadline credited back as a timeout', async () => {
  // The usual timeout: Flue ends the submission at its own durability's timeout, before the store's deadline.
  assert.deepEqual(await testRunSettlement({ outcome: 'failed', error: { type: 'submission_timeout', message: 'The submission timed out.' } }, 'sub_1', undefined),
    { kind: 'failed', failure: 'deadline', creditBack: 'timeout' });
  assert.deepEqual(await testRunSettlement({ outcome: 'aborted' }, 'sub_1', undefined), { kind: 'failed', failure: 'deadline', creditBack: 'timeout' });
});

test('a test run is credited back as a direct message is: never while its installation is suspended or ended', async (t) => {
  const credits: Array<{ run: RunRef; reason: CreditBackReason }> = [];
  configurePlatformFunding({
    ...EVERY_PROVIDER_FUNDED,
    funding: async () => 'platform',
    admit: async () => 'admitted',
    charge: async () => undefined,
    ...NO_RUN_FEES,
    creditBack: async (run, reason) => {
      credits.push({ run, reason });
      return { kind: 'credited', usageMicros: 1 as UsageMicros };
    },
  });
  t.after(() => {
    resetInstallationAdmissionForTests();
    resetPlatformFundingForTests();
  });
  const port = cloudflareTestRunInstancePort(
    scopeInstallationEnv({ CHICKPEA_TENANCY: 'installation' } as PlatformEnv, { installationId: 'inst_credit' }),
  );
  // cancel_pending runs on a suspended installation, and erasure on an ended one.
  configureInstallationAdmission(async () => 'refused');
  await port.creditBack('sub_suspended', 'chickpea');
  assert.deepEqual(credits, []);
  configureInstallationAdmission(async () => 'admitted');
  await port.creditBack('sub_admitted', 'chickpea');
  assert.deepEqual(credits, [{ run: { installationId: 'inst_credit', runId: 'sub_admitted' }, reason: 'chickpea' }]);
});

// Defects caught: the settlement read joining a stalled read through the stub
// that stalled, and the reply read through it after a new stub answered.
test('a stalled settlement read is joined through a new stub, which also reads the reply', async (t) => {
  const history = {
    v: 1,
    conversationId: 'conv_1',
    offset: '0_9',
    messages: [
      { id: 'm_user', role: 'user', parts: [{ type: 'text', text: 'How many tickets?' }] },
      { id: 'm_reply', role: 'assistant', submissionId: 'sub_1', parts: [
        { type: 'text', text: 'Checking.' },
        { type: 'dynamic-tool', toolName: 'bash', toolCallId: 'one', input: {}, state: 'output-available', output: '2' },
        { type: 'text', text: 'Rechecking.' },
        { type: 'dynamic-tool', toolName: 'bash', toolCallId: 'two', input: {}, state: 'output-available', output: '2' },
        { type: 'text', text: 'Two tickets.' }, { type: 'text', text: 'Both open.' },
      ] },
      { id: 'm_other', role: 'assistant', submissionId: 'sub_2', parts: [{ type: 'text', text: 'Other run.' }] },
    ],
    settlements: [{ submissionId: 'sub_1', outcome: 'completed' }],
  };
  const agentObject = cutAgentObject((request) => new URL(request.url).searchParams.get('view') === 'history'
    ? Response.json(history)
    : Response.json([{ type: 'stream-checkpoint' }, { type: 'submission-settled', submissionId: 'sub_1', outcome: 'completed' }]));
  const settled = await acrossStalledReads(t, () => readSettledAgentSubmissionBounded(
    { [agentObjectBindingName(CHICKPEA_TEST_TURN_AGENT_NAME)]: agentObject.namespace },
    { agentName: CHICKPEA_TEST_TURN_AGENT_NAME, instanceId: 'agent_1', submissionId: 'sub_1' },
  ));
  assert.equal(settled?.outcome, 'completed');
  assert.equal(settled?.completed?.reply.text, 'Two tickets.\n\nBoth open.');
  assert.equal(settled?.completed?.history.messages[1]?.parts.length, 6);
  assert.equal(agentObject.stubs(), 2);
});

const BUDGET_CARDS = {
  caption: 'Budget recommendations',
  cards: [
    { title: 'Spring sale', subtitle: 'Raise to $48/day', actions: [{ label: 'Approve' }, { label: 'Dismiss' }] },
    { title: 'Brand', subtitle: 'Lower to $20/day', link: 'https://ads.example.com/brand', actions: [{ label: 'Approve' }, { label: 'Dismiss' }] },
  ],
};

// Defect caught: a practice run that presented cards settles without them, or with buttons that read as pressable links.
test('a practice run that presents two cards settles with both, their buttons, and nothing pressed, in the shape a real run shows', async () => {
  const settled = await testRunSettlement(answered('Two changes to approve.', {
    slackDisplayComponents: [[{ kind: 'cards', spec: BUDGET_CARDS }, { kind: 'chart', spec: { title: 'Spend by hour', type: 'line', categories: ['6am', '7am'], series: [{ name: 'Spend', values: [40, 71] }] } }]],
  }), 'sub_1', undefined);
  assert.equal(settled.kind, 'answered');
  const components = settled.kind === 'answered' ? settled.components : undefined;
  assert.deepEqual(components, [
    {
      kind: 'cards', shows: 'post', title: 'Budget recommendations',
      cards: [
        { title: 'Spring sale', text: 'Raise to $48/day', buttons: [{ label: 'Approve', opens: 'press' }, { label: 'Dismiss', opens: 'press' }], state: 'open' },
        { title: 'Brand', text: 'Lower to $20/day', buttons: [{ label: 'Open', opens: 'link' }, { label: 'Approve', opens: 'press' }, { label: 'Dismiss', opens: 'press' }], state: 'open' },
      ],
    },
    { kind: 'chart', shows: 'post', title: 'Spend by hour' },
  ]);
});

test('a practice answer can consist of cards alone', async () => {
  const answer = await testRunSettlement(answered('', {
    slackDisplayComponents: [[{ kind: 'cards', spec: BUDGET_CARDS }]],
  }), 'sub_1', undefined);
  assert.equal(answer.kind, 'answered');
  assert.equal(answer.components?.[0]?.kind, 'cards');
  assert.equal(answer.reply, '');
});

test('a preview that asks a question settles with the question under the post, with its options; a table rides in the post', async () => {
  const settled = await testRunSettlement(answered('', {
    routineResult: [{ outcome: 'succeeded', message: 'Spend is pacing high.' }],
    slackScheduledSurface: [{ kind: 'question', question: { question: 'Raise the daily budget to $120?', options: [{ label: 'Raise to $120', recommended: true }, { label: 'Keep $100' }] } }],
    slackTablePresentation: [{
      caption: 'Campaign spend so far today', presentation: 'static',
      columns: [{ header: 'Campaign' }, { header: 'Spend', type: 'number' }],
      rows: [['Spring sale', 61], ['Brand', 22], ['Retargeting', 9], ['Search', 8], ['Video', 6], ['Display', 4], ['Social', 3]],
    }],
  }), 'sub_1', undefined);
  assert.equal(settled.kind, 'answered');
  const components = settled.kind === 'answered' ? settled.components : undefined;
  assert.deepEqual(components, [
    { kind: 'table', shows: 'post', title: 'Campaign spend so far today' },
    {
      kind: 'question', shows: 'thread', title: 'Raise the daily budget to $120?',
      buttons: [{ label: 'Raise to $120', opens: 'press' }, { label: 'Keep $100', opens: 'press' }], state: 'open',
    },
  ]);
  const plain = await testRunSettlement(answered('No components.'), 'sub_1', undefined);
  assert.equal(plain.kind === 'answered' && 'components' in plain, false, 'an answer with none carries no list');
});

test("a preview of a run with several posts settles each post's components under that post, numbered as its posts are, with the real run's ids", async () => {
  const ignore = { kind: 'actions', actions: { actions: [{ label: 'Ignore' }] } };
  const table = {
    caption: 'Errors by page', presentation: 'static', columns: [{ header: 'Page' }, { header: 'Errors', type: 'number' }],
    rows: [['Cart', 61], ['Search', 22], ['Home', 9], ['Login', 8], ['Help', 6], ['Blog', 4], ['Docs', 3]],
  };
  const settled = await testRunSettlement(answered('', {
    // A blank second post is no post: the run's third is the second to go out.
    routineResult: [{ outcome: 'succeeded', message: 'Checkout errors doubled.', moreMessages: [' ', 'Search got slower.'] }],
    // Flue keeps a data part's latest write, which holds every post's.
    slackScheduledSurface: [[ignore, { ...ignore, post: 2 }, { ...ignore, post: 3 }]],
    slackTablePresentation: [[{ ...table, post: 3 }]],
  }), 'sub_1', undefined, 0, 'preview_1');
  assert.equal(settled.kind, 'answered');
  if (settled.kind !== 'answered') return;
  const ignoreShown = { kind: 'next_steps', shows: 'post', buttons: [{ label: 'Ignore', opens: 'press' }], state: 'open' };
  assert.deepEqual(settled.components, [
    ignoreShown,
    { kind: 'table', shows: 'post', title: 'Errors by page', post: 2 },
    { ...ignoreShown, post: 2 },
  ], "the blank post's buttons go nowhere; the third post's go with the second post out");
  assert.deepEqual(settled.captured?.map(({ id }) => id), [
    uiSurfaceId('practice:preview_1', 'interactive'), uiSurfaceId('practice:preview_1', 'post:2:interactive'),
  ], "a press on a preview's component finds it by the id its real run gives it");
  assert.deepEqual(settled.captured?.map(({ spec }) => spec), Array(2).fill({ ...ignore, inMessage: true }));
  const pressed = pressCaptured(settled.captured!, { nextStep: 'Ignore', byUserId: 'U1' }, 1);
  assert.equal(pressed.ok, true);
  assert.deepEqual(pressed.captured.map(({ status }) => status), ['resolved', 'open']);
  assert.match(pressed.question, /on your earlier post \(actions [a-f0-9]{8}\)\./);

  const live = await testRunSettlement(answered('Here it is.', { slackScheduledSurface: [ignore] }), 'sub_1', undefined);
  assert.equal(live.kind, 'answered');
  assert.deepEqual(live.components, [{ ...ignoreShown, shows: 'thread' }]);
  assert.deepEqual(live.captured?.[0]?.spec, ignore);
});

test('a turn that carried a pressed card and showed its outcome settles with that card settled, by you, and the other card still open', async () => {
  const runKey = 'practice:inst_cards';
  const pressedAt = Date.UTC(2026, 11, 9, 9, 30);
  const captured = {
    id: 'a'.repeat(32), namespace: 'ui', workspaceId: 'T1', channelId: 'test_abc', threadTs: '', conversationThreadTs: '', conversationKind: 'im',
    agentId: 'agent_a', turnJobId: runKey, requesterUserId: 'U1',
    spec: { kind: 'cards', cards: BUDGET_CARDS },
    cardSettlements: { 1: { pick: { slot: 5, byUserId: 'U1', at: pressedAt }, outcome: { tone: 'done', text: 'Left at $25/day', at: pressedAt + 20_000, shown: true } } },
    status: 'open', createdAt: pressedAt - 60_000, updatedAt: pressedAt + 20_000, expiresAt: pressedAt + 7 * 24 * 60 * 60_000,
  };
  const settled = await testRunSettlement(answered('Left Brand as it is.', { slackCapturedSurfaces: [[captured]] }), 'sub_1', undefined, pressedAt + 60_000);
  assert.equal(settled.kind, 'answered');
  if (settled.kind !== 'answered') return;
  const [cards] = settled.components!;
  assert.equal(cards!.cards![0]!.state, 'open');
  assert.deepEqual(cards!.cards![0]!.buttons, [{ label: 'Approve', opens: 'press' }, { label: 'Dismiss', opens: 'press' }], 'the other card keeps its buttons');
  assert.deepEqual(cards!.cards![1], {
    title: 'Brand', text: 'Lower to $20/day',
    buttons: [{ label: 'Open', opens: 'link' }, { label: 'Approve', opens: 'press' }, { label: 'Dismiss', opens: 'press' }],
    state: 'settled',
    press: { button: 'Dismiss', by: { you: true }, at: new Date(pressedAt).toISOString() },
    outcome: { tone: 'done', text: 'Left at $25/day', at: new Date(pressedAt + 20_000).toISOString(), shown: true },
  });
  assert.deepEqual(settled.captured, [captured], 'the set is carried to the next turn as it stands');
  const empty = await testRunSettlement(answered(''), 'sub_2', undefined, pressedAt + 90_000, 'inst_next', settled.captured);
  assert.equal(empty.kind, 'failed', 'cards from a previous turn cannot stand in for a missing answer');
});
