import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import {
  ADMIN_IMAGE_SOURCES,
  adminAvatarUrl,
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

/** Every object in recorded blocks, by its path: each string a control token could be. */
function paths(value: unknown, path = ''): string[] {
  if (typeof value !== 'object' || value === null) return [];
  return [...(path ? [path] : []), ...Object.entries(value).flatMap(([key, entry]) => paths(entry, path ? `${path}.${key}` : key))];
}

/** A recorded message with the text in every field the projection reads text from. */
function everywhere(text: string): StoredSlackMessage[] {
  const mrkdwn = { type: 'mrkdwn', text };
  const plain = { type: 'plain_text', text };
  const option = { text: plain, description: mrkdwn, value: 'v' };
  const confirm = { title: plain, text: mrkdwn, confirm: plain, deny: plain };
  const elements = [
    { type: 'button', action_id: 'a', text: plain, accessibility_label: text, confirm },
    { type: 'button', action_id: 'a', text: mrkdwn, url: 'https://example.com' },
    { type: 'static_select', action_id: 'a', placeholder: plain, options: [option] },
    { type: 'checkboxes', action_id: 'a', options: [option] },
    { type: 'datepicker', action_id: 'a', placeholder: plain },
  ];
  const cells = [[{ type: 'raw_text', text }], [{ type: 'raw_text', text }]];
  const card = { type: 'card', title: plain, subtitle: mrkdwn, body: plain, subtext: mrkdwn, hero_image: { image_url: 'https://example.com/a.png', alt_text: text }, actions: elements };
  const blocks = [
    { type: 'markdown', text },
    { type: 'section', text: mrkdwn, fields: [mrkdwn, plain], accessory: elements[0] },
    { type: 'context', elements: [mrkdwn, plain] },
    { type: 'actions', elements },
    ...['plain_text_input', 'number_input', 'email_text_input', 'url_text_input'].map((type) => (
      { type: 'input', label: plain, hint: mrkdwn, element: { type, action_id: 'a', placeholder: plain, initial_value: text } })),
    { type: 'table', rows: cells },
    { type: 'data_table', caption: text, rows: cells },
    card,
    { type: 'carousel', elements: [card] },
    { type: 'container', title: mrkdwn, child_blocks: [{ type: 'section', text: mrkdwn }] },
    { type: 'data_visualization', title: text, chart: { type: 'bar', axis_config: { categories: [text], x_label: text, y_label: text }, series: [{ name: text, data: [{ value: 1 }] }] } },
    { type: 'data_visualization', title: text, chart: { type: 'pie', segments: [{ label: text, value: 1 }] } },
  ];
  return [
    agent({ username: text, blocks }),
    agent({ text }),
    agent({ text, mrkdwn: false }),
    agent({ chunks: [{ type: 'markdown_text', text }, { type: 'task_update', id: 't', title: text, details: text }] }),
  ];
}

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

  const title = { type: 'plain_text', text: 'Title' };
  const control = (action_id: string) => ({ type: 'button', action_id, text: { type: 'plain_text', text: 'Go' } });
  const unissued = [
    { type: 'input', element: { type: 'plain_text_input', action_id: 'no-label' } },
    { type: 'input', label: 'Name', element: { type: 'plain_text_input', action_id: 'label-is-not-a-text-object' } },
    { type: 'input', label: { type: 'image', text: 'Name' }, element: control('label-of-no-text-type') },
    { type: 'card', actions: [control('card-with-no-title')] },
    { type: 'carousel', elements: [{ type: 'card', actions: [control('carousel-card-with-no-title')] }, { type: 'section', accessory: control('not-a-card') }] },
    { type: 'container', child_blocks: [{ type: 'actions', elements: [control('container-with-no-title')] }] },
    { type: 'container', title, child_blocks: [{ type: 'input', element: control('nested-no-label') }, { type: 'actions', elements: [control('drawn')] }] },
    { type: 'input', label: title, element: control('labelled') },
  ];
  assert.equal(resolveControl(unissued, '0.element'), undefined, 'an input block with no label draws nothing, so its element is no control');
  const recorded = [...Object.values(await webChatFixtures()).map((stored) => stored.blocks ?? []), unissued];
  for (const blocks of recorded) {
    const issued = tokens(displayMessage(agent({ blocks }), DISPLAY_OPTIONS));
    const resolved = paths(blocks).filter((path) => resolveControl(blocks, path) !== undefined);
    assert.deepEqual(resolved.sort(), issued.sort(), 'exactly the issued tokens resolve');
  }
  assert.deepEqual(tokens(displayMessage(agent({ blocks: unissued }), DISPLAY_OPTIONS)), ['6.child_blocks.1.elements.0', '7.element']);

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
    assert.equal(display.blocks, undefined, String(type));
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

test('an image loads only from a host in the Content-Security-Policy, matched as a whole host', () => {
  for (const [url, allowed] of [
    ['https://avatars.slack-edge.com/a.png', true],
    ['https://a.b.slack-edge.com/a.png', true],
    ['https://secure.gravatar.com/avatar/1', true],
    ['https://slack-edge.com/a.png', false],
    ['https://.slack-edge.com/a.png', false],
    ['https://a..slack-edge.com/a.png', false],
    ['https://evilslack-edge.com/a.png', false],
    ['https://slack-edge.com.evil.example/a.png', false],
    ['https://evil.example/.slack-edge.com/a.png', false],
    ['https://avatars.slack-edge.com:8443/a.png', false],
    ['http://avatars.slack-edge.com/a.png', false],
    ['https://user:pass@avatars.slack-edge.com/a.png', false],
    ['https://gravatar.com/avatar/1', false],
    ['https://x.secure.gravatar.com/avatar/1', false],
    ['https://chickpea.example.evil.example/a.png', false],
    [`${SELF_ORIGIN}/chickpea-avatars/agent-defaults/teal.png`, false],
    ['data:image/png;base64,AAAA', false],
    ['javascript:alert(1)', false],
    ['/chickpea-avatars/agent-defaults/teal.png', false],
    [7, false],
  ] as const) {
    assert.equal(adminImageUrl(url) !== undefined, allowed, String(url));
  }
});

test('an avatar loads from Admin\'s own origin only at the paths that serve avatars', () => {
  for (const [path, allowed] of [
    ['/chickpea-avatars/agent-defaults/teal.png', true],
    ['/assets/agents/agent_pipeline/avatar/3', true],
    ['/assets/i/installation_1/agents/agent_pipeline/avatar/3', true],
    ['/assets/agents/agent%20one/avatar/3', true],
    ['/', false],
    ['/admin', false],
    ['/admin/api/session/sign-out', false],
    ['/admin/api/agents/agent_pipeline/delete?confirm=1', false],
    ['/assets/agents/agent_pipeline/avatar/3/../../../../../admin/api/export', false],
    ['/assets/agents/a%2F..%2F..%2F..%2Fadmin/avatar/3', false],
    ['/assets/agents/a%5C..%5Cadmin/avatar/3', false],
    ['/assets/agents/agent_pipeline/avatar/3?next=/admin', false],
    ['/assets/agents/agent_pipeline/avatar/latest', false],
    ['/assets/agents/agent_pipeline/memory', false],
    ['/chickpea-avatars/agent-defaults/../../admin', false],
    ['/chickpea-avatars/agent-defaults/a/b.png', false],
    ['/chickpea-avatars/other/teal.png', false],
  ] as const) {
    assert.equal(adminAvatarUrl(`${SELF_ORIGIN}${path}`, SELF_ORIGIN) !== undefined, allowed, path);
  }
  assert.equal(adminAvatarUrl('https://avatars.slack-edge.com/a.png', SELF_ORIGIN), 'https://avatars.slack-edge.com/a.png');
  assert.equal(adminAvatarUrl(`${SELF_ORIGIN}/chickpea-avatars/agent-defaults/teal.png`), undefined, 'with no origin of its own named, only the CSP hosts pass');
  assert.equal(adminAvatarUrl('https://other.example/chickpea-avatars/agent-defaults/teal.png', SELF_ORIGIN), undefined);

  const hero = (image_url: string) => ({ type: 'card', title: { type: 'plain_text', text: 'Deal' }, hero_image: { type: 'image', image_url, alt_text: 'Logo' } });
  const avatar = `${SELF_ORIGIN}/chickpea-avatars/agent-defaults/teal.png`;
  const display = displayMessage(agent({
    username: 'Pipeline', icon_url: `${SELF_ORIGIN}/admin/api/session/sign-out`,
    blocks: [hero('https://files.slack-edge.com/logo.png'), hero('https://images.example.net/logo.png'), hero('javascript:alert(1)'),
      hero(avatar), hero(`${SELF_ORIGIN}/admin/api/session/sign-out`)],
  }), DISPLAY_OPTIONS);
  assert.deepEqual(display.sender, { name: 'Pipeline' }, 'an avatar at any other path of Admin\'s origin is left out');
  assert.deepEqual(display.blocks?.map((block) => (block as { image?: unknown }).image), [
    { alt: 'Logo', src: 'https://files.slack-edge.com/logo.png' },
    { alt: 'Logo', href: 'https://images.example.net/logo.png' },
    { alt: 'Logo' },
    { alt: 'Logo', href: avatar },
    { alt: 'Logo', href: `${SELF_ORIGIN}/admin/api/session/sign-out` },
  ], 'a card image never loads from Admin\'s own origin');
  assert.equal(displayMessage(agent({ icon_url: avatar }), DISPLAY_OPTIONS).sender.avatar, avatar);
  assert.equal(displayMessage(agent({ icon_url: 'https://images.example.net/avatar.png' }), DISPLAY_OPTIONS).sender.avatar, undefined);
});

// Defect caught: an Agent in a Channel drawn as a letter tile, as its messages carry the avatar URL the gateway publishes for Slack.
test('an Agent\'s gateway-published avatar is shown from Admin\'s own avatar route, and no other host\'s image is', () => {
  const published = 'https://cdn.gateway.example/avatars/binding_1/agent_pipeline/rev_3.png';
  const served = `${SELF_ORIGIN}/assets/i/installation_1/agents/agent_pipeline/avatar/3`;
  const shown = (icon_url: string, agentAvatar = { published, served }) =>
    displayMessage(agent({ icon_url }), { ...DISPLAY_OPTIONS, agentAvatar }).sender.avatar;
  for (const [what, icon, avatar] of [
    ['the Agent\'s published avatar', published, served],
    ['an avatar from the default pool', `${SELF_ORIGIN}/chickpea-avatars/agent-defaults/teal.png`, `${SELF_ORIGIN}/chickpea-avatars/agent-defaults/teal.png`],
    ['an uploaded avatar on Admin\'s origin', `${SELF_ORIGIN}/assets/agents/agent_pipeline/avatar/3`, `${SELF_ORIGIN}/assets/agents/agent_pipeline/avatar/3`],
    ['an uploaded avatar that names its installation', served, served],
    ['a person\'s Slack avatar', 'https://avatars.slack-edge.com/a.png', 'https://avatars.slack-edge.com/a.png'],
    ['another Agent\'s avatar on the gateway\'s host', 'https://cdn.gateway.example/avatars/binding_1/agent_other/rev_3.png', undefined],
    ['an earlier revision on the gateway\'s host', 'https://cdn.gateway.example/avatars/binding_1/agent_pipeline/rev_2.png', undefined],
    ['the published URL with a query', `${published}?size=512`, undefined],
    ['a hostile URL', 'https://evil.example/avatars/binding_1/agent_pipeline/rev_3.png', undefined],
    ['a script URL', 'javascript:alert(1)', undefined],
  ] as const) {
    assert.equal(shown(icon), avatar, what);
  }
  assert.equal(displayMessage(agent({ icon_url: published }), DISPLAY_OPTIONS).sender.avatar, undefined, 'with no Agent avatar named, it is left out');
  assert.equal(shown(published, { published, served: `${SELF_ORIGIN}/admin/api/session/sign-out` }), undefined,
    'and it is shown only from a path that serves avatars');
  assert.equal(shown(published, { published, served: 'https://evil.example/avatar.png' }), undefined);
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

const HOSTILE_MENTIONS = [
  `<@${SLACK_IDS.stranger}|<@${SLACK_IDS.teammate}>>`,
  `<@${SLACK_IDS.stranger}`,
  `<@ ${SLACK_IDS.stranger}`,
  `<@${SLACK_IDS.stranger}|label with no end`,
  `<#${SLACK_IDS.privateChannel}|secret-plans`,
  `<!subteam^${SLACK_IDS.agentGroup}`,
  `&lt;@${SLACK_IDS.stranger}`,
  `&lt;#${SLACK_IDS.privateChannel}|plans`,
  `<slack://user?team=${SLACK_IDS.workspace}&id=${SLACK_IDS.stranger}|x>`,
  `<slack://user?team=${SLACK_IDS.workspace}&amp;id=${SLACK_IDS.stranger}>`,
  `&lt;slack://user?team=${SLACK_IDS.workspace}&amp;id=${SLACK_IDS.stranger}|x&gt;`,
  `[x](slack://user?team=${SLACK_IDS.workspace}&id=${SLACK_IDS.stranger})`,
  `[<@${SLACK_IDS.stranger}](slack://channel?id=${SLACK_IDS.privateChannel})`,
  `see slack://channel?team=${SLACK_IDS.workspace}&id=${SLACK_IDS.privateChannel} now`,
  `SLACK://user?id=${SLACK_IDS.stranger}`,
  `<@<slack://x>${SLACK_IDS.stranger}>`,
  `<<@X|@${SLACK_IDS.stranger}\n>`,
  `<!subteam^S0OTHERGRP1|&lt;@${SLACK_IDS.stranger}&gt;>`,
  `<!subteam^S0OTHERGRP1|slack://user?id=${SLACK_IDS.stranger}>`,
  `<@${SLACK_IDS.stranger}|${'a'.repeat(300)}>`,
  `<@${SLACK_IDS.stranger.repeat(10)}>`,
  `<sl<sl<sl<sl<sl<sl<slack://a>ack://a>ack://a>ack://a>ack://a>ack://a>ack://user?id=${SLACK_IDS.stranger}>`,
  `<@<@<@<@<@<@<slack://a>${SLACK_IDS.stranger}`,
  `\uE0000\uE001 <@${SLACK_IDS.stranger}\uE000`,
  `<@${SLACK_IDS.stranger}|${SLACK_IDS.teammate}${' '.repeat(250)}>`,
  `&lt;#${SLACK_IDS.privateChannel}|${SLACK_IDS.stranger}${'x'.repeat(250)}&gt;`,
  `<@U0${SLACK_IDS.stranger}>`,
  `<@<@${SLACK_IDS.teammate}>${SLACK_IDS.stranger}>`,
  `<@U0<slack://x>${SLACK_IDS.stranger}>`,
  `<@slack://user?team=${SLACK_IDS.workspace}&id=${SLACK_IDS.stranger}>`,
  `hi <#slack://channel?team=${SLACK_IDS.workspace}&id=${SLACK_IDS.privateChannel}|general>`,
  `&lt;!SUBTEAM^Xslack://user?team=${SLACK_IDS.workspace}&id=${SLACK_IDS.stranger}`,
];

test('no Slack id survives in any text field, whatever shape the mention or link around it takes', () => {
  const ids = Object.values(SLACK_IDS);
  for (const text of HOSTILE_MENTIONS) {
    for (const stored of everywhere(`before ${text} after`)) {
      const json = JSON.stringify(displayMessage(stored, DISPLAY_OPTIONS));
      const what = JSON.stringify(text);
      for (const id of ids) assert.ok(!json.includes(id), `${what}: the display model contains ${id}`);
      assert.doesNotMatch(json, /[UWCGDST]0[A-Z0-9]{8,}/, `${what}: a Slack id`);
      assert.doesNotMatch(json, /slack:\/\//i, `${what}: a slack:// link`);
      assert.doesNotMatch(json, /(?:<|&lt;)(?:#|!subteam\^|@(?!\d+>))[ \t]*[^\s<>|&"\\]/i, `${what}: a mention left open`);
      assert.doesNotMatch(json, /[\uE000\uE001]/, `${what}: a placeholder`);
    }
  }
  for (const text of HOSTILE_MENTIONS) {
    for (let cut = 1; cut < text.length; cut += 1) {
      const json = JSON.stringify(project({ chunks: [text.slice(0, cut), text.slice(cut)].flatMap((part) => [
        { type: 'task_update', id: 't', details: part }, { type: 'markdown_text', text: part },
      ]) }));
      for (const id of ids) assert.ok(!json.includes(id), `${JSON.stringify(text)} cut at ${cut}: the display model contains ${id}`);
    }
  }
  const someone = [{ kind: 'user', name: 'someone' }];
  assert.deepEqual(project({ chunks: [{ type: 'task_update', id: 't', details: '<@U0' }, { type: 'task_update', id: 't', details: 'U0TESTID123>' }] }),
    { from: 'agent', sender: { name: '' }, tasks: [{ title: '', status: 'pending', details: '<@0>' }], names: someone },
    'a mention split between two updates of a task is one mention');
  assert.deepEqual(project({ text: `<@U0OUTER123|U0TESTID123${' '.repeat(190)}>` }),
    { from: 'agent', sender: { name: '' }, text: { type: 'mrkdwn', text: '<@0>' }, names: someone },
    'a mention with a label too long to keep is still a mention');
  assert.deepEqual(project({ text: `before <@${SLACK_IDS.stranger} after` }).text, { type: 'mrkdwn', text: 'before  after' });
  assert.deepEqual(project({ text: `before ${'<sl'.repeat(6)}<slack://a>${'ack://a>'.repeat(6)} after` }).text, { type: 'mrkdwn', text: '' },
    'text nested to outlast the passes draws nothing');
  const input = (initial_value: string) => project({ blocks: [{
    type: 'input', label: { type: 'plain_text', text: 'Who' }, element: { type: 'plain_text_input', action_id: 'a', initial_value },
  }] }).blocks;
  assert.deepEqual(input(`<@${SLACK_IDS.teammate}> in <#${SLACK_IDS.channel}> and <@${SLACK_IDS.stranger}>`), [{
    type: 'input', label: { type: 'plain_text', text: 'Who' },
    element: { type: 'plain_text_input', token: '0.element', initial: '@Dana Ruiz in #deal-desk and @someone' },
  }], 'a field\'s starting text names people the way plain text does');
  assert.deepEqual(project({ text: `<slack://user?id=${SLACK_IDS.stranger}|Dana's profile> and [the channel](slack://channel?id=${SLACK_IDS.channel})` }).text,
    { type: 'mrkdwn', text: 'Dana\'s profile and the channel' }, 'a slack:// link leaves its label');
  assert.deepEqual(project({ text: '<@U0TEAMMATE1|<@U0REQUESTER>> <@5> a < b <https://example.com|x> <!here>' }).text,
    { type: 'mrkdwn', text: '<@0>> <@1> a < b <https://example.com|x> <!here>' });
});

test('projecting costs time in proportion to the text, and a message projects a bounded amount of it', () => {
  const size = 200_000;
  const shapes = ['&lt;@|', '<@|', '&lt;slack://', '<@U1|&lt;', '[&lt;@', '<!subteam^S1|@a ', '&lt;#C1|x&gt;'];
  const started = performance.now();
  const texts = [...shapes.map((shape) => shape.repeat(Math.ceil(size / shape.length))), `<@${' '.repeat(size)}x`, `<@U1|${'&lt;@U1|'.repeat(size / 8)}`];
  for (const text of texts) {
    displayMessage(agent({ text }), DISPLAY_OPTIONS);
    displayMessage(agent({ text, mrkdwn: false }), DISPLAY_OPTIONS);
  }
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 3000, `eighteen ${size}-character projections took ${Math.round(elapsed)} ms: each takes a few when a pass is linear, and seconds when it is not`);

  const long = 'word '.repeat(100_000);
  const display = displayMessage(agent({
    username: long,
    blocks: Array.from({ length: 20 }, () => ({ type: 'section', text: { type: 'mrkdwn', text: long }, fields: [{ type: 'plain_text', text: long }] })),
    chunks: Array.from({ length: 20 }, (_, index) => ({ type: index % 2 ? 'markdown_text' : 'task_update', id: 't', title: long, details: long, text: long })),
  }), DISPLAY_OPTIONS);
  let projected = 0;
  walk([display], (_key, value) => { if (typeof value === 'string') projected += value.length; });
  assert.ok(projected > 100_000 && projected <= 201_000, `a message of ${long.length * 81} characters projects ${projected}`);
});

test('blocks that draw nothing leave the message its text', () => {
  const title = { type: 'plain_text', text: 'Title' };
  const empty = [
    { type: 'section' }, { type: 'section', text: 'not a text object', fields: [7] }, { type: 'actions', elements: [{ type: 'overflow' }] },
    { type: 'context', elements: [] }, { type: 'context', elements: [{ type: 'image', image_url: 'https://example.com/a.png' }] },
    { type: 'markdown', text: '' }, { type: 'table', rows: [] }, { type: 'data_table' }, { type: 'carousel', elements: [{ type: 'card' }] },
    { type: 'input', element: { type: 'plain_text_input', action_id: 'a' } }, { type: 'card' }, { type: 'container' }, { type: 'data_visualization' },
  ];
  assert.deepEqual(project({ text: 'fallback', blocks: empty }), { from: 'agent', sender: { name: '' }, text: { type: 'mrkdwn', text: 'fallback' }, names: [] });
  for (const drawn of [
    { type: 'section', accessory: { type: 'button', action_id: 'a', text: title } }, { type: 'section', fields: [title] },
    { type: 'data_table', caption: 'Deals' }, { type: 'container', title }, { type: 'card', title },
  ]) {
    const display = project({ text: 'fallback', blocks: [...empty, drawn] });
    assert.equal(display.text, undefined, drawn.type);
    assert.equal(display.blocks?.length, 1, drawn.type);
  }
});

test('a recorded message is read by the type of each field, whatever it holds', () => {
  const untyped = {
    from: 7, ts: 1765400000, username: 42, icon_url: { href: 'https://avatars.slack-edge.com/a.png' }, text: 9, mrkdwn: 'no',
    streaming: 'yes', blocks: 'blocks', chunks: 'chunks', reactions: [7, 'eyes', null, '+1::skin-tone-3', 'wave::skin-tone-9', 'Not A Name', ['x'], { a: 1 }],
  } as unknown as StoredSlackMessage;
  assert.deepEqual(displayMessage(untyped, DISPLAY_OPTIONS), { from: 'agent', sender: { name: '' }, reactions: ['eyes', '+1::skin-tone-3'], names: [] });
  for (const reactions of ['eyes', 7, { length: 1, 0: 'eyes' }, null]) {
    assert.equal(displayMessage({ from: 'agent', reactions } as unknown as StoredSlackMessage, DISPLAY_OPTIONS).reactions, undefined);
  }
  for (const garbage of [null, undefined, 7, 'text', []]) {
    assert.deepEqual(displayMessage(garbage as unknown as StoredSlackMessage, DISPLAY_OPTIONS), { from: 'agent', sender: { name: '' }, names: [] });
  }
  assert.deepEqual(mentionedIds(untyped), { user: [], channel: [], group: [] });
});

test('a button\'s text is plain text, and containers nest only so deep', () => {
  const display = project({ blocks: [{ type: 'actions', elements: [
    { type: 'button', text: { type: 'mrkdwn', text: '<https://evil.example|*Open*>' }, url: 'https://example.com/a' },
  ] }] });
  assert.deepEqual(display.blocks, [{ type: 'actions', elements: [
    { type: 'button', text: { type: 'plain_text', text: '<https://evil.example|*Open*>' }, url: 'https://example.com/a' },
  ] }]);

  let nested: unknown = { type: 'actions', elements: [{ type: 'button', action_id: 'deep', text: { type: 'plain_text', text: 'Deep' } }] };
  for (let level = 0; level < 20_000; level += 1) nested = { type: 'container', title: { type: 'plain_text', text: 'Level' }, child_blocks: [nested] };
  const deep = JSON.stringify(project({ blocks: [nested] }));
  assert.equal(deep.match(/"container"/g)?.length, 8);
  assert.doesNotMatch(deep, /Deep/);
  assert.equal(resolveControl([nested], `0${'.child_blocks.0'.repeat(20_000)}.elements.0`), undefined, 'a control too deep to draw is not issued');
});
