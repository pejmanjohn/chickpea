import assert from 'node:assert/strict';
import { test } from 'node:test';

import { onboardingCompanion, type CompanionFacts, type CompanionTeammateFacts } from '../src/admin/onboarding-companion.ts';

const CLAUDE_CODE = 'https://claude.ai/oauth/claude-code-client-metadata';

type Run = NonNullable<CompanionFacts['practiceRuns']>[number];

const NOTHING_YET: CompanionFacts = {
  app: { clientId: CLAUDE_CODE, name: 'Claude Code' },
  setup: { version: 1 },
  teammate: null,
  helloThread: null,
  practiceRuns: [],
  replied: false,
};

const TEAMMATE: CompanionTeammateFacts = {
  name: 'Order Desk',
  handle: 'orders',
  avatarUrl: 'https://chickpea.example.test/assets/agents/agent_orders/avatar/1',
  links: { slack: 'https://slack.com/app_redirect?team=T123&channel=D456' },
  connections: [
    { connectionId: 'connection_shopify', name: 'Shopify', status: 'waiting_for_setup' },
    { connectionId: 'connection_gmail', name: 'Gmail', status: 'ready' },
    { connectionId: 'connection_notion', name: 'Notion', status: 'needs_attention' },
    { connectionId: 'connection_off', name: 'Linear', status: 'off' },
  ],
};

test('the app is named in Chickpea\'s words, or not at all', () => {
  assert.equal(onboardingCompanion(NOTHING_YET).app, 'Claude Code');
  assert.equal(onboardingCompanion({ ...NOTHING_YET, app: { clientId: 'https://chatgpt.com/oauth/codex/client.json', name: null } }).app, 'Codex');
  assert.equal(onboardingCompanion({ ...NOTHING_YET, app: { clientId: 'client_registered', name: 'codex' } }).app, 'Codex',
    'a known registered name');
  assert.equal(onboardingCompanion({ ...NOTHING_YET, app: { clientId: 'client_registered', name: 'Totally Real App' } }).app, null,
    'an app\'s own claimed name never becomes a heading');
  assert.equal(onboardingCompanion({ ...NOTHING_YET, app: null }).app, null);
});

test('drafted comes from the milestone, or from a teammate that exists', () => {
  assert.equal(onboardingCompanion(NOTHING_YET).drafted, false);
  assert.equal(onboardingCompanion({ ...NOTHING_YET, setup: { version: 1, draftedAt: 5 } }).drafted, true);
  assert.equal(onboardingCompanion({ ...NOTHING_YET, teammate: TEAMMATE }).drafted, true);
});

test('the teammate and each of its connections become rows, without the turned-off one', () => {
  const companion = onboardingCompanion({ ...NOTHING_YET, teammate: TEAMMATE });
  assert.deepEqual(companion.teammate, {
    name: 'Order Desk',
    handle: 'orders',
    avatarUrl: TEAMMATE.avatarUrl,
    slackUrl: TEAMMATE.links!.slack,
    slackThread: false,
  });
  assert.deepEqual(companion.connections, [
    { ref: 'connection_shopify', service: 'Shopify', state: 'pending' },
    { ref: 'connection_gmail', service: 'Gmail', state: 'connected' },
    { ref: 'connection_notion', service: 'Notion', state: 'needs_attention' },
  ]);
  const bare = onboardingCompanion({ ...NOTHING_YET, teammate: { name: 'Bare', connections: [] } });
  assert.deepEqual(bare.teammate, { name: 'Bare', handle: null, avatarUrl: null, slackUrl: null, slackThread: false });
  assert.deepEqual(onboardingCompanion(NOTHING_YET).connections, []);
});

test('with the hello\'s place known, the Slack link opens the hello\'s thread instead of the Chickpea app', () => {
  const companion = onboardingCompanion({
    ...NOTHING_YET,
    teammate: TEAMMATE,
    helloThread: { channelId: 'D0HELLO', messageTs: '1796371295.028349' },
  });
  // Without thread_ts, Slack opens the DM, where a new message reaches Chickpea.
  assert.equal(companion.teammate!.slackUrl, 'https://slack.com/archives/D0HELLO/p1796371295028349?thread_ts=1796371295.028349&cid=D0HELLO');
  assert.equal(companion.teammate!.slackThread, true);

  const linkless = onboardingCompanion({
    ...NOTHING_YET,
    teammate: { name: 'Bare', connections: [] },
    helloThread: { channelId: 'D0HELLO', messageTs: '1796371295.028349' },
  });
  assert.equal(linkless.teammate!.slackThread, true, 'the hello\'s thread needs no app link');
});

test('the test drive row follows listed runs, and practicedAt keeps it done after the hour', () => {
  const practice = (facts: Partial<CompanionFacts>) => onboardingCompanion({ ...NOTHING_YET, teammate: TEAMMATE, ...facts }).practice;
  assert.deepEqual(practice({ practiceRuns: null }), { state: 'unavailable' });
  assert.deepEqual(practice({ practiceRuns: null, setup: { version: 1, practicedAt: 9 } }), { state: 'unavailable' });
  assert.deepEqual(practice({ practiceRuns: [] }), { state: 'waiting' });
  const run = (status: Run['status'], question = 'Q1?'): Run => ({ status, question });
  assert.deepEqual(practice({ practiceRuns: [run('admitted')] }), { state: 'running' });
  assert.deepEqual(practice({ practiceRuns: [run('answered'), run('running', 'Q2?')] }), { state: 'running', answered: 1 });
  assert.deepEqual(practice({ practiceRuns: [run('answered'), run('answered', 'Q2?'), run('failed', 'Q3?')] }), { state: 'done', answered: 2 });
  assert.deepEqual(practice({ practiceRuns: [run('failed')] }), { state: 'waiting' }, 'a failed run is not an answer');
  // Three questions, one rerun after a fix: three answered, not four.
  assert.deepEqual(practice({ practiceRuns: [run('answered', 'Q2?'), run('answered', 'Q3?'), run('answered', 'Q2?'), run('answered')] }), { state: 'done', answered: 3 }, 'a rerun is the same question');
  assert.deepEqual(practice({ practiceRuns: [run('answered'), run('failed')] }), { state: 'done', answered: 1 }, 'a rerun that failed takes nothing from the answer before it');
  assert.deepEqual(practice({ practiceRuns: [], setup: { version: 1, practicedAt: 9 } }), { state: 'done' }, 'after the hour, practicedAt alone');
});

test('practice never counts as the Slack reply', () => {
  const companion = onboardingCompanion({
    ...NOTHING_YET,
    teammate: TEAMMATE,
    setup: { version: 1, draftedAt: 5, practicedAt: 9 },
    practiceRuns: [{ status: 'answered', question: 'Did order 42 ship?' }],
  });
  assert.equal(companion.practice.state, 'done');
  assert.equal(companion.replied, false);
  assert.equal(onboardingCompanion({ ...NOTHING_YET, replied: true }).replied, true);
});

test('no field carries a token or a setup link', () => {
  const companion = onboardingCompanion({
    ...NOTHING_YET,
    teammate: TEAMMATE,
    setup: { version: 1, draftedAt: 5, practicedAt: 9 },
    practiceRuns: [{ status: 'answered', question: 'Did order 42 ship?' }],
  });
  const body = JSON.stringify(companion);
  assert.doesNotMatch(body, /\/setup\/|token|secret|xox|Bearer|runToken|clientId/i);
  assert.deepEqual(Object.keys(companion).sort(), ['app', 'connections', 'drafted', 'practice', 'replied', 'teammate']);
});
