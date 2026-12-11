import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import {
  ADMIN_IMAGE_SOURCES,
  adminImageUrl,
  displayMessage,
  mentionedIds,
  resolveControl,
  type DisplayMessage,
  type StoredSlackMessage,
} from '../src/web-chat/display-model.ts';
import { DISPLAY_OPTIONS, SELF_ORIGIN, SLACK_IDS, webChatFixtures } from './helpers/web-chat-fixtures.ts';

const FORBIDDEN_KEYS = new Set([
  'action_id', 'block_id', 'value', 'private_metadata', 'response_url', 'callback_id', 'trigger_id',
  'user', 'user_id', 'channel', 'channel_id', 'team', 'team_id', 'thread_ts', 'ts', 'id',
]);

function walk(value: unknown, visit: (key: string, value: unknown) => void): void {
  if (Array.isArray(value)) {
    for (const entry of value) walk(entry, visit);
  } else if (typeof value === 'object' && value !== null) {
    for (const [key, entry] of Object.entries(value)) {
      visit(key, entry);
      walk(entry, visit);
    }
  }
}

function tokens(display: DisplayMessage): string[] {
  const found: string[] = [];
  walk(display, (key, value) => {
    if (key === 'token') found.push(value as string);
  });
  return found;
}

const agent = (message: Partial<StoredSlackMessage>): StoredSlackMessage => ({ from: 'agent', ...message });
const project = (message: Partial<StoredSlackMessage>) => displayMessage(agent(message), DISPLAY_OPTIONS);

test('no projected fixture carries a forbidden field or an id from Slack, a surface, a proposal or a setup', async () => {
  const secrets = [...Object.values(SLACK_IDS), 'proposal_0123456789', 'browser_action_1', 'setup_one', 'connection_one', 'private-seed'];
  const fixtures = await webChatFixtures();
  const recorded = JSON.stringify(fixtures);
  for (const present of [SLACK_IDS.requester, SLACK_IDS.stranger, SLACK_IDS.privateChannel, SLACK_IDS.agentGroup, '"action_id"', '"block_id"', '"value"']) {
    assert.ok(recorded.includes(present), `the recorded fixtures carry ${present}, so the scan below can fail`);
  }
  assert.match(recorded, /\b[a-f0-9]{32}\b/, 'the recorded fixtures carry a surface id');
  for (const [name, stored] of Object.entries(fixtures)) {
    const display = displayMessage(stored, DISPLAY_OPTIONS);
    walk(display, (key) => assert.ok(!FORBIDDEN_KEYS.has(key), `${name}: the display model has a "${key}" field`));
    const json = JSON.stringify(display);
    for (const secret of secrets) assert.ok(!json.includes(secret), `${name}: the display model contains ${secret}`);
    assert.doesNotMatch(json, /\b[UWCGDST]0[A-Z0-9]{8,}\b/, `${name}: a Slack id`);
    assert.doesNotMatch(json, /\b[a-f0-9]{32}\b/, `${name}: a surface id`);
    assert.doesNotMatch(json, /chickpea[.:]ui|chickpea[.:]host/, `${name}: an action or block id`);
  }
});

test('every control token resolves to the recorded element it was issued for, and nothing else resolves', async () => {
  let controls = 0;
  for (const [name, stored] of Object.entries(await webChatFixtures())) {
    for (const token of tokens(displayMessage(stored, DISPLAY_OPTIONS))) {
      const element = resolveControl(stored.blocks, token);
      assert.equal(typeof element?.action_id, 'string', `${name}: ${token} resolves to a recorded control`);
      assert.equal(element?.url, undefined, `${name}: ${token} is not a link button`);
      controls += 1;
    }
  }
  assert.ok(controls > 40, `the fixtures hold ${controls} controls`);

  const blocks = [
    { type: 'section', text: { type: 'mrkdwn', text: 'Pick' }, accessory: { type: 'button', action_id: 'a', text: { type: 'plain_text', text: 'Go' }, value: 'v' } },
    { type: 'actions', elements: [
      { type: 'button', action_id: 'link', text: { type: 'plain_text', text: 'Open' }, url: 'https://example.com' },
      { type: 'overflow', action_id: 'more' },
      { type: 'static_select', action_id: 'pick', options: [] },
    ] },
    { type: 'rich_text', elements: [{ type: 'button', action_id: 'hidden', text: { type: 'plain_text', text: 'x' } }] },
  ];
  assert.equal(resolveControl(blocks, '0.accessory')?.action_id, 'a');
  assert.equal(resolveControl(blocks, '1.elements.2')?.action_id, 'pick');
  for (const token of ['', '0', '1', '1.elements', '1.elements.0', '1.elements.1', '2.elements.0', '0.text', '0.accessory.text',
    '0.__proto__', '0.constructor', '9.accessory', '1.elements.-1', '1.elements.2.options', 'accessory']) {
    assert.equal(resolveControl(blocks, token), undefined, `"${token}" names no issued control`);
  }
  assert.equal(resolveControl(undefined, '0.accessory'), undefined);
});

test('an interactive element keeps what draws and drops what acts', () => {
  const display = project({ blocks: [{
    type: 'actions', block_id: 'chickpea.ui.v1:b', elements: [
      {
        type: 'button', action_id: 'chickpea.ui.v1:question:0', value: 'surface:0', style: 'danger', text: { type: 'plain_text', text: 'Delete', emoji: true },
        confirm: { title: { type: 'plain_text', text: 'Sure?' }, text: { type: 'plain_text', text: 'Gone.' }, confirm: { type: 'plain_text', text: 'Yes' }, deny: { type: 'plain_text', text: 'No' }, style: 'danger' },
      },
      { type: 'button', action_id: 'link', text: { type: 'plain_text', text: 'Open' }, url: 'https://example.com/a', value: 'x' },
      { type: 'button', action_id: 'link', text: { type: 'plain_text', text: 'Bad' }, url: 'javascript:alert(1)' },
      {
        type: 'static_select', action_id: 'pick', placeholder: { type: 'plain_text', text: 'Choose' },
        options: [{ text: { type: 'plain_text', text: 'A' }, value: 's:0' }, { text: { type: 'plain_text', text: 'B' }, value: 's:1' }],
        initial_option: { text: { type: 'plain_text', text: 'B' }, value: 's:1' },
      },
      { type: 'users_select', action_id: 'who', initial_user: SLACK_IDS.stranger },
      { type: 'datepicker', action_id: 'day', initial_date: '2026-12-14' },
      { type: 'datepicker', action_id: 'day', initial_date: 'tomorrow' },
      { type: 'plain_text_input', action_id: 'text', initial_value: 'hello', multiline: true, max_length: 3000, dispatch_action_config: {} },
      { type: 'overflow', action_id: 'more', options: [] },
    ],
  }] });
  const plain = (text: string) => ({ type: 'plain_text', text });
  assert.deepEqual(display.blocks, [{
    type: 'actions', elements: [
      { type: 'button', text: plain('Delete'), token: '0.elements.0', style: 'danger', confirm: { title: plain('Sure?'), text: plain('Gone.'), confirm: plain('Yes'), deny: plain('No'), style: 'danger' } },
      { type: 'button', text: plain('Open'), url: 'https://example.com/a' },
      { type: 'button', text: plain('Bad') },
      { type: 'static_select', token: '0.elements.3', placeholder: plain('Choose'), options: [{ text: plain('A') }, { text: plain('B') }], initial: [1] },
      { type: 'users_select', token: '0.elements.4', options: [{ text: plain('Sam Rivera') }, { text: plain('Dana Ruiz') }] },
      { type: 'datepicker', token: '0.elements.5', initial: '2026-12-14' },
      { type: 'datepicker', token: '0.elements.6' },
      { type: 'plain_text_input', token: '0.elements.7', initial: 'hello', multiline: true, max_length: 3000 },
    ],
  }]);
});

test('a type the projection does not list draws nothing, whatever an object inherits under that name', () => {
  const leak = { action_id: 'a', block_id: 'b', value: 'v', text: { type: 'plain_text', text: 'x' } };
  for (const type of ['constructor', 'toString', '__proto__', 'hasOwnProperty', 'valueOf', 'rich_text', 7, undefined]) {
    const display = project({ blocks: [
      { ...leak, type },
      { type: 'actions', elements: [{ ...leak, type }] },
      { type: 'section', accessory: { ...leak, type } },
      { type: 'data_visualization', title: 't', chart: { ...leak, type } },
    ] });
    assert.deepEqual(display.blocks, [{ type: 'actions', elements: [] }, { type: 'section' }], String(type));
  }
});

test('mentions become references into the message\'s names, resolved with the viewer\'s visibility', () => {
  const text = [
    `<@${SLACK_IDS.teammate}> and <@${SLACK_IDS.stranger}> and <@${SLACK_IDS.teammate}|dana> and <@W0ENTERPRISE>`,
    `<#${SLACK_IDS.channel}|old-name> <#${SLACK_IDS.channel}> <#${SLACK_IDS.privateChannel}|secret-plans>`,
    `<!subteam^${SLACK_IDS.agentGroup}|@sprout> <!subteam^S0OTHERGRP1> <!SUBTEAM^S0SHOUTING1|@@loud>`,
    '<!date^1765400000^{date_short}|Dec 10> <!here> @\u2060channel <https://example.com|link> &lt;@U0ESCAPED01&gt; &lt;b&gt;',
  ].join('\n');
  const expected = [
    '<@0> and <@1> and <@0> and <@2>',
    '<@3> <@3> <@4>',
    '<@5> <@6> <@7>',
    '<!date^1765400000^{date_short}|Dec 10> <!here> @\u2060channel <https://example.com|link> <@8> &lt;b&gt;',
  ].join('\n');
  const shown = [
    '@Dana Ruiz and @someone and @Dana Ruiz and @someone',
    '#deal-desk #deal-desk #private-channel',
    '@sprout @someone @loud',
    '<!date^1765400000^{date_short}|Dec 10> <!here> @\u2060channel <https://example.com|link> @someone &lt;b&gt;',
  ].join('\n');
  const names = [
    { kind: 'user', name: 'Dana Ruiz' }, { kind: 'user', name: 'someone' }, { kind: 'user', name: 'someone' },
    { kind: 'channel', name: 'deal-desk' }, { kind: 'channel', name: 'private-channel' },
    { kind: 'group', name: 'sprout' }, { kind: 'group', name: 'someone' }, { kind: 'group', name: 'loud' },
    { kind: 'user', name: 'someone' },
  ];
  const display = project({
    blocks: [{ type: 'section', text: { type: 'mrkdwn', text } }, { type: 'markdown', text }, { type: 'section', text: { type: 'plain_text', text } }],
  });
  assert.deepEqual(display.names, names);
  assert.deepEqual(display.blocks, [
    { type: 'section', text: { type: 'mrkdwn', text: expected } },
    { type: 'markdown', text: expected },
    { type: 'section', text: { type: 'plain_text', text: shown } },
  ]);
  assert.deepEqual(project({ text }), { from: 'agent', sender: { name: '' }, text: { type: 'mrkdwn', text: expected }, names });
  assert.deepEqual(project({ text, mrkdwn: false }).text, { type: 'plain_text', text: shown, emoji: false });
  assert.deepEqual(project({ chunks: [{ type: 'markdown_text', text }] }).markdown, expected);
  assert.deepEqual(mentionedIds(agent({ text })), {
    user: [SLACK_IDS.teammate, SLACK_IDS.stranger, 'W0ENTERPRISE', 'U0ESCAPED01'],
    channel: [SLACK_IDS.channel, SLACK_IDS.privateChannel],
    group: [SLACK_IDS.agentGroup, 'S0OTHERGRP1', 'S0SHOUTING1'],
  });
});

test('an image the Admin page may not load becomes a link, and an avatar it may not load is left out', () => {
  for (const [url, allowed] of [
    ['https://avatars.slack-edge.com/a.png', true],
    ['https://a.b.slack-edge.com/a.png', true],
    ['https://secure.gravatar.com/avatar/1', true],
    [`${SELF_ORIGIN}/chickpea-avatars/agent-defaults/teal.png`, true],
    ['https://slack-edge.com/a.png', false],
    ['https://evilslack-edge.com/a.png', false],
    ['https://slack-edge.com.evil.example/a.png', false],
    ['https://evil.example/.slack-edge.com/a.png', false],
    ['https://avatars.slack-edge.com:8443/a.png', false],
    ['http://avatars.slack-edge.com/a.png', false],
    ['https://user:pass@avatars.slack-edge.com/a.png', false],
    ['https://gravatar.com/avatar/1', false],
    ['https://chickpea.example.evil.example/a.png', false],
    ['data:image/png;base64,AAAA', false],
    ['javascript:alert(1)', false],
    ['/chickpea-avatars/agent-defaults/teal.png', false],
    [7, false],
  ] as const) {
    assert.equal(adminImageUrl(url, SELF_ORIGIN) !== undefined, allowed, String(url));
  }
  assert.equal(adminImageUrl(`${SELF_ORIGIN}/a.png`), undefined, 'with no origin of its own named, only the CSP hosts pass');

  const hero = (image_url: string) => ({ type: 'card', title: { type: 'plain_text', text: 'Deal' }, hero_image: { type: 'image', image_url, alt_text: 'Logo' } });
  const display = displayMessage(agent({
    username: 'Pipeline', icon_url: 'https://images.example.net/avatar.png',
    blocks: [hero('https://files.slack-edge.com/logo.png'), hero('https://images.example.net/logo.png'), hero('javascript:alert(1)')],
  }), DISPLAY_OPTIONS);
  assert.deepEqual(display.sender, { name: 'Pipeline' });
  assert.deepEqual(display.blocks?.map((block) => (block as { image?: unknown }).image), [
    { alt: 'Logo', src: 'https://files.slack-edge.com/logo.png' },
    { alt: 'Logo', href: 'https://images.example.net/logo.png' },
    { alt: 'Logo' },
  ]);
});

test('the image sources the projection allows are the ones in Admin\'s Content-Security-Policy', () => {
  const routes = readFileSync(new URL('../src/admin/routes.ts', import.meta.url), 'utf8');
  const sources = [...routes.matchAll(/img-src ([^;]+);/g)].map((match) => match[1]!.split(' '));
  assert.equal(sources.length, 1, 'Admin states one img-src');
  assert.deepEqual(sources[0], ["'self'", 'data:', ...ADMIN_IMAGE_SOURCES]);
});

test('a stream folds into the text and the task list Slack would show', () => {
  const display = project({
    streaming: true,
    chunks: [
      { type: 'task_update', id: 'task_1', title: 'Check HubSpot', status: 'in_progress' },
      { type: 'markdown_text', text: 'Four ' },
      { type: 'task_update', id: 'task_2', title: 'Write it up', status: 'pending' },
      { type: 'task_update', id: 'task_1', title: 'Check HubSpot', status: 'complete', details: 'Read 4 deals. ' },
      { type: 'markdown_text', text: `deals for <@${SLACK_IDS.teammate}>.` },
      { type: 'task_update', id: 'task_1', status: 'sideways', details: `Asked <@${SLACK_IDS.stranger}>.` },
      { type: 'plan_update', title: 'ignored' },
      'not a chunk',
    ],
  });
  assert.deepEqual(display, {
    from: 'agent', sender: { name: '' }, streaming: true,
    tasks: [
      { title: 'Check HubSpot', status: 'complete', details: 'Read 4 deals. Asked <@0>.' },
      { title: 'Write it up', status: 'pending' },
    ],
    markdown: 'Four deals for <@1>.',
    names: [{ kind: 'user', name: 'someone' }, { kind: 'user', name: 'Dana Ruiz' }],
  });
});

test('a message keeps its sender, time and reactions, and falls back to its text only when nothing else draws', () => {
  assert.deepEqual(displayMessage({
    from: 'person', ts: '1765400000.000200', username: 'Sam Rivera', text: 'hello', reactions: ['eyes', 'Not A Name', '+1'],
  }, DISPLAY_OPTIONS), {
    from: 'person', sender: { name: 'Sam Rivera' }, at: 1765400000000,
    text: { type: 'mrkdwn', text: 'hello' }, reactions: ['eyes', '+1'], names: [],
  });
  const blocks = [{ type: 'rich_text', elements: [] }, { type: 'image', image_url: 'https://example.com/a.png' }, 'x', null];
  assert.deepEqual(project({ text: 'fallback', blocks }).text, { type: 'mrkdwn', text: 'fallback' }, 'blocks that do not draw leave the text');
  assert.equal(project({ text: 'fallback', blocks: [{ type: 'markdown', text: 'shown' }] }).text, undefined);
  assert.equal(project({ ts: 'soon' }).at, undefined);
});
