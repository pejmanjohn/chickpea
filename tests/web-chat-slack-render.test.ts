import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';

import { displayMessage } from '../src/web-chat/display-model.ts';
import { FakeDocument, FakeElement } from './helpers/web-chat-dom.ts';
import {
  DISPLAY_OPTIONS,
  loadSlackRenderer,
  NOW,
  RENDER_OPTIONS,
  webChatFixtures,
} from './helpers/web-chat-fixtures.ts';

const render = loadSlackRenderer();
const GOLDEN = new URL('./fixtures/web-chat/slack-render.golden.html', import.meta.url);

const GLOBAL_ATTRIBUTES = ['class'];
const TAGS: Record<string, string[]> = {
  div: ['role', 'data-sk-drawn'], span: ['aria-hidden'], p: [], br: [], hr: [], h3: [], strong: [], em: [], s: [], code: [], pre: [], blockquote: [],
  ul: [], ol: ['start'], li: [], table: [], thead: [], tbody: [], tr: [], caption: [], th: ['scope', 'colspan'], td: [],
  figure: [], figcaption: [], progress: ['max', 'value'], time: ['datetime'], details: ['open'], summary: [],
  a: ['href', 'target', 'rel', 'download'], img: ['src', 'alt', 'data-sk-preview'], label: [],
  button: ['type', 'disabled', 'aria-label', 'data-sk-control', 'data-sk-same', 'data-sk-confirm-title', 'data-sk-confirm-text',
    'data-sk-confirm-ok', 'data-sk-confirm-cancel', 'data-sk-confirm-style'],
  select: ['multiple', 'aria-label', 'data-sk-control', 'data-sk-same'], option: ['value', 'disabled', 'hidden', 'selected', 'data-sk-choice'],
  fieldset: ['aria-label', 'data-sk-control', 'data-sk-same'],
  input: ['type', 'value', 'checked', 'disabled', 'placeholder', 'maxlength', 'step', 'aria-label', 'data-sk-control', 'data-sk-same', 'data-sk-choice'],
  textarea: ['rows', 'placeholder', 'maxlength', 'aria-label', 'data-sk-control', 'data-sk-same'],
};
const VALUES: Record<string, RegExp> = {
  class: /^sk-[a-z0-9_-]+( sk-[a-z0-9_-]+)*$/,
  href: /^(https?:\/\/|mailto:|\/admin\/api\/agents\/agent_pipeline\/chat\/files\/[0-9a-f]{16,}$)/,
  src: /^https?:\/\//,
  'data-sk-preview': /^$/,
  target: /^_blank$/,
  rel: /^noopener noreferrer$/,
  type: /^(button|checkbox|text|number|email|url|date|time|datetime-local)$/,
  role: /^status$/,
  'data-sk-control': /^(?:\d+(\.[a-z_]+|\.\d+)*|[0-9a-f]{16,1024})$/,
  'data-sk-drawn': /^[a-z0-9]+\.[a-z0-9]+$/,
  'data-sk-same': /^[a-z0-9]+\.[a-z0-9]+$/,
  'data-sk-choice': /^[a-z0-9]+\.[a-z0-9]+$/,
};
const TAG = /^<(\/?)([a-z0-9]+)((?: [a-z-]+(?:="[^"<>]*")?)*)>/;

/** Every `<` opens an allowlisted tag whose attributes are allowlisted, double-quoted, and well-formed for their kind. */
function assertAllowlisted(html: string, what: string): void {
  for (let at = html.indexOf('<'); at >= 0; at = html.indexOf('<', at + 1)) {
    const tag = TAG.exec(html.slice(at));
    assert.ok(tag, `${what}: a "<" that opens no well-formed tag at ${JSON.stringify(html.slice(at, at + 80))}`);
    const [, closing, name, attributes] = tag;
    const allowed = TAGS[name!];
    assert.ok(allowed, `${what}: <${name}> is not an allowed tag`);
    if (closing) assert.equal(attributes, '', `${what}: </${name}> carries attributes`);
    for (const [, attribute, value] of attributes!.matchAll(/ ([a-z-]+)(?:="([^"]*)")?/g)) {
      assert.ok([...GLOBAL_ATTRIBUTES, ...allowed].includes(attribute!), `${what}: <${name} ${attribute}> is not an allowed attribute`);
      const shape = VALUES[attribute!];
      if (shape) assert.match(value ?? '', shape, `${what}: <${name} ${attribute}="${value}">`);
    }
  }
}

function golden(rendered: Record<string, string>): string {
  const sections = Object.entries(rendered).map(([name, html]) =>
    `<section data-fixture="${name}">\n<h2>${name}</h2>\n${html.replace(/></g, '>\n<')}\n</section>`);
  return [
    '<!doctype html>',
    '<!-- Written by tests/web-chat-slack-render.test.ts with UPDATE_WEB_CHAT_GOLDEN=1. Open in a browser to review. -->',
    '<meta charset="utf-8">',
    '<title>Web chat renderer fixtures</title>',
    '<link rel="stylesheet" href="../../../assets/admin-ui/slack-render.css">',
    ...sections,
    '',
  ].join('\n');
}

test('messages from Chickpea\'s own emitters render to the reviewed HTML, from allowlisted tags only', async () => {
  const rendered: Record<string, string> = {};
  for (const [name, stored] of Object.entries(await webChatFixtures())) {
    rendered[name] = render.message(displayMessage(stored, DISPLAY_OPTIONS), RENDER_OPTIONS);
    assertAllowlisted(rendered[name], name);
  }
  rendered['status-line'] = render.status('Checking HubSpot…');
  const html = golden(rendered);
  if (process.env.UPDATE_WEB_CHAT_GOLDEN === '1') writeFileSync(GOLDEN, html);
  assert.ok(existsSync(GOLDEN), 'run once with UPDATE_WEB_CHAT_GOLDEN=1 to write the golden file');
  assert.equal(html, readFileSync(GOLDEN, 'utf8'));
});

const PAYLOADS = [
  '<script>alert(1)</script>',
  '&lt;script&gt;alert(1)&lt;/script&gt;',
  '&amp;lt;script&amp;gt;alert(1)&amp;lt;/script&amp;gt;',
  '<javascript:alert(1)|click me>',
  '<JaVaScRiPt:alert(1)>',
  '< javascript:alert(1)|spaced>',
  '<data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==|data>',
  '<vbscript:msgbox(1)|vb>',
  '<https://example.com/"onmouseover="alert(1)|quote in url>',
  '<https://example.com|"><img src=x onerror=alert(1)>>',
  '<https://example.com|<script>alert(1)</script>>',
  '<https://example.com|&lt;img src=x onerror=alert(1)&gt;>',
  '<javascript:alert(1)|&lt;script&gt;alert(1)&lt;/script&gt;>',
  '\\<img src=x onerror=alert(1)\\> \\<script\\>alert(1)\\</script\\>',
  '<https://example.com/a|b|<b>c</b>>',
  '<<https://example.com|x>>',
  '<https://user:secret@example.com|credentials>',
  '<//example.com/relative|relative>',
  '<@0"onclick="alert(1)>',
  '<@U0REQUESTER|"><svg onload=alert(1)>>',
  '<#C0PRIVATE01|<i>label</i>>',
  '<!date^1765400000^{date} <b>|<img src=x onerror=alert(1)>>',
  '<!subteam^S0AGENTGRP1|@<u>ops</u>>',
  '<!here|<b>>',
  '[click](javascript:alert(1))',
  '[click](data:text/html,<script>alert(1)</script>)',
  '[click](https://example.com "title\\" onmouseover=\\"alert(1)")',
  '[<img src=x onerror=alert(1)>](https://example.com)',
  '![alt"onerror="alert(1)](https://example.com/x.png)',
  '![x](javascript:alert(1))',
  '<img src=x onerror=alert(1)>',
  '<svg/onload=alert(1)>',
  '<iframe src="javascript:alert(1)"></iframe>',
  '<a href="javascript:alert(1)">x</a>',
  '<details open ontoggle=alert(1)>',
  '<style>*{background:url(javascript:alert(1))}</style>',
  '`<script>alert(1)</script>`',
  '```\n</code></pre><script>alert(1)</script>\n```',
  '> <script>alert(1)</script>',
  '| <script>a</script> | b |\n| --- | --- |\n| <img onerror=x> | "\'>< |',
  '- [x] <input onfocus=alert(1) autofocus>',
  '# <script>alert(1)</script>',
  'https://example.com/"><script>alert(1)</script>',
  'javascript:alert(1)',
  '"><script>alert(1)</script>',
  '\' onmouseover=\'alert(1)',
  '\uE0000\uE001 \uE0009\uE001',
  ':key:<script>',
  '*<script>*_<b>_~<i>~',
  'constructor',
  '__proto__',
  ':constructor: :toString: <!date^1765400000^{constructor} {toString}|<b>fallback</b>>',
];

/** A display message with the payload in every field the renderer reads, as a model that ignored the projection would send it. */
function hostile(payload: string): unknown {
  const mrkdwn = { type: 'mrkdwn', text: payload };
  const plain = { type: 'plain_text', text: payload };
  const option = { text: plain, description: mrkdwn, value: payload, [payload]: payload };
  const confirm = { title: plain, text: mrkdwn, confirm: plain, deny: plain, style: payload };
  const button = { type: 'button', token: payload, text: plain, style: payload, url: payload, confirm, label: payload };
  const elements = [
    button,
    { type: 'button', token: payload, text: mrkdwn, confirm, label: payload },
    ...['static_select', 'multi_static_select', 'checkboxes', 'users_select', 'multi_conversations_select'].map((type) => (
      { type, token: payload, placeholder: plain, options: [option, payload, null], initial: [payload, 0] })),
    ...['datepicker', 'timepicker', 'datetimepicker', 'plain_text_input', 'number_input', 'email_text_input', 'url_text_input'].map((type) => (
      { type, token: payload, placeholder: plain, initial: payload, max_length: payload, multiline: payload, decimal: payload })),
    { type: 'plain_text_input', token: payload, placeholder: mrkdwn, initial: payload, multiline: true, max_length: 10 },
    { type: payload, token: payload },
  ];
  const card = { type: 'card', title: plain, subtitle: mrkdwn, body: plain, subtext: mrkdwn, image: { alt: payload, src: payload, href: payload }, actions: elements };
  const cells = [[{ text: payload }, { text: payload, number: true }], [{ text: payload, number: payload }, payload]];
  return {
    from: 'agent',
    sender: { name: payload, avatar: payload },
    at: payload,
    streaming: true,
    tasks: [{ title: payload, status: payload, details: payload }, { title: payload, status: 'complete', details: payload }],
    markdown: payload,
    text: mrkdwn,
    reactions: [payload],
    names: [{ kind: payload, name: payload }, { kind: 'channel', name: payload }, payload],
    blocks: [
      { type: 'markdown', text: payload },
      { type: 'section', text: mrkdwn, fields: [mrkdwn, plain], accessory: button },
      { type: 'section', text: { type: 'mrkdwn', text: `<@0> <@1> <@2> <@9> ${payload}` } },
      { type: 'context', elements: [mrkdwn, plain, payload] },
      { type: 'actions', elements },
      ...elements.map((element) => ({ type: 'input', label: plain, hint: mrkdwn, optional: true, element })),
      { type: 'table', rows: cells, columns: [{ align: payload, wrap: false }, payload] },
      { type: 'data_table', caption: payload, rows: cells, page_size: payload, row_header: payload },
      card,
      { type: 'carousel', elements: [card, payload] },
      { type: 'container', title: mrkdwn, collapsible: true, collapsed: payload, blocks: [{ type: 'section', text: mrkdwn }] },
      { type: 'container', title: plain, blocks: payload },
      { type: 'data_visualization', title: payload, chart: { type: payload, categories: [payload], series: [{ name: payload, values: [payload, 3] }], x_label: payload, y_label: payload } },
      { type: payload, text: payload },
    ],
  };
}

test('hostile text in any field of a display message renders as text: no tag or attribute outside the allowlist', () => {
  for (const payload of PAYLOADS) {
    const what = JSON.stringify(payload);
    const message = hostile(payload);
    assertAllowlisted(render.message(message, RENDER_OPTIONS), what);
    assertAllowlisted(render.message({ ...(message as object), from: 'person' }, RENDER_OPTIONS), `${what} from a person`);
    assertAllowlisted(render.mrkdwn(payload, [{ kind: 'user', name: payload }], RENDER_OPTIONS), `${what} as mrkdwn`);
    assertAllowlisted(render.markdown(payload, [{ kind: 'user', name: payload }], RENDER_OPTIONS), `${what} as markdown`);
    assertAllowlisted(render.plain(payload), `${what} as plain_text`);
    assertAllowlisted(render.status(payload), `${what} as a status line`);
  }
  for (const garbage of [undefined, null, 7, 'text', [], { blocks: 'x', names: 'y', sender: 3 }]) {
    assertAllowlisted(render.message(garbage, RENDER_OPTIONS), JSON.stringify(garbage) ?? 'undefined');
  }
});

const FILES = '/admin/api/agents/agent_pipeline/chat/files/';
const TOKEN = 'ab12'.repeat(12);

// Defect caught: a file drawn with no way to download it, an image never previewed, or a file field breaking out of its attribute.
test('a message\'s files draw as Slack\'s chips, with a preview for an image, and only from the page\'s own download path', () => {
  const message = {
    from: 'agent', sender: { name: 'Pipeline' }, names: [], text: { type: 'plain_text', text: 'Attached.' },
    files: [
      { name: 'pipeline report.csv', type: 'text/plain', size: 2_300, token: TOKEN },
      { name: 'chart.png', type: 'image/png', size: 3_355_443, token: `${TOKEN}cd`, image: true },
      { name: 'empty.txt', type: 'text/plain', size: 512, token: `${TOKEN}ef` },
    ],
  };
  const html = render.message(message, { ...RENDER_OPTIONS, files: FILES });
  assertAllowlisted(html, 'files');
  for (const text of [message.text, undefined]) {
    const person = render.message({ ...message, from: 'person', text }, { ...RENDER_OPTIONS, files: FILES });
    assertAllowlisted(person, 'person files');
    assert.ok(person.includes(`href="${FILES}${TOKEN}" download="pipeline report.csv"`));
  }
  const chips = [...html.matchAll(/<a class="sk-file-chip" href="([^"]+)" download="([^"]+)"><span class="sk-file-name">([^<]+)<\/span><span class="sk-file-size">([^<]+)<\/span><span class="sk-file-get">Download<\/span><\/a>/g)]
    .map(([, href, download, name, size]) => [href, download, name, size]);
  assert.deepEqual(chips, [
    [`${FILES}${TOKEN}`, 'pipeline report.csv', 'pipeline report.csv', '2 KB'],
    [`${FILES}${TOKEN}cd`, 'chart.png', 'chart.png', '3.2 MB'],
    [`${FILES}${TOKEN}ef`, 'empty.txt', 'empty.txt', '512 B'],
  ]);
  assert.deepEqual(
    [...html.matchAll(/<a class="sk-file-preview" href="([^"]+)" download="[^"]+"><img data-sk-preview alt="([^"]+)"><\/a>/g)].map(([, href, alt]) => [href, alt]),
    [[`${FILES}${TOKEN}cd`, 'chart.png']], 'only the file marked as an image is previewed, and its image is drawn with no address to load yet',
  );
  const sizes = (bytes: number[]) => [...render.message({ ...message, files: bytes.map((size) => ({ ...message.files[0], size })) }, { ...RENDER_OPTIONS, files: FILES })
    .matchAll(/<span class="sk-file-size">([^<]+)</g)].map(([, size]) => size);
  assert.deepEqual(sizes([0, 1, 1023, 1024, 1_048_063, 1_048_064, 1_048_575, 1_048_576, 8 * 1_048_576]),
    ['0 B', '1 B', '1023 B', '1 KB', '1023 KB', '1 MB', '1 MB', '1 MB', '8 MB'], 'a size never reads as 1024 KB');
  assert.ok(html.indexOf('sk-files') > html.indexOf('Attached.'), 'under the reply\'s text');

  assert.doesNotMatch(render.message(message, RENDER_OPTIONS), /sk-file/, 'a page that names no download path draws no file');
  for (const token of ['', 'AB12', '../../../admin/logout', `${TOKEN}"`, 'javascript:alert(1)', 7, null]) {
    assert.doesNotMatch(render.message({ ...message, files: [{ ...message.files[1], token }] }, { ...RENDER_OPTIONS, files: FILES }), /sk-file/,
      `a token the read route does not make: ${JSON.stringify(token)}`);
  }
  for (const payload of PAYLOADS) {
    const hostile = { ...message, files: [{ name: payload, type: payload, size: payload, token: TOKEN, image: true }, payload, null, { token: payload, image: payload }] };
    const drawn = render.message(hostile, { ...RENDER_OPTIONS, files: FILES });
    assertAllowlisted(drawn, `a file named ${JSON.stringify(payload)}`);
    assert.match(drawn, /sk-file-chip/);
  }
});

test('the allowlist scan itself refuses what it must', () => {
  for (const html of [
    '<script>alert(1)</script>',
    '<img src="https://example.com/x.png" onerror="alert(1)">',
    '<a href="javascript:alert(1)">x</a>',
    '<a href="/admin/logout">x</a>',
    '<img src="/admin/api/agents/agent_pipeline/chat/files/abababababababab" alt="">',
    '<img data-sk-preview="x" alt="">',
    '<a href=https://example.com>x</a>',
    '<div class="sk-text" style="x">',
    '<div class="admin">',
    '<input type="image">',
    'a < b',
  ]) {
    assert.throws(() => assertAllowlisted(html, html), html);
  }
});

test('Slack\'s three escaped characters decode exactly once, in every grammar', () => {
  assert.equal(render.mrkdwn('a &amp; b &lt;c&gt; &amp;lt;d&amp;gt; &quot;'), 'a &amp; b &lt;c&gt; &amp;lt;d&amp;gt; &amp;quot;');
  assert.equal(render.plain('2 &lt; 3 &amp;amp; 4'), '2 &lt; 3 &amp;amp; 4');
  assert.equal(render.markdown('2 &lt; 3'), '<p class="sk-p">2 &lt; 3</p>');
  assert.equal(render.mrkdwn('`&lt;b&gt;`'), '<code class="sk-code">&lt;b&gt;</code>');
  assert.equal(render.markdown('`&lt;b&gt;`'), '<p class="sk-p"><code class="sk-code">&amp;lt;b&amp;gt;</code></p>');
});

test('a link is live only for http, https and mailto, parsed as a URL', () => {
  const link = (url: string) => `<a class="sk-link" href="${url}" target="_blank" rel="noopener noreferrer">`;
  assert.equal(render.mrkdwn('<https://example.com/a?x=1&amp;y=2|the *report*>'), `${link('https://example.com/a?x=1&amp;y=2')}the *report*</a>`);
  assert.equal(render.mrkdwn('<mailto:sam@example.com>'), `${link('mailto:sam@example.com')}mailto:sam@example.com</a>`);
  assert.equal(render.mrkdwn('<https://example.com/a|b|c>'), `${link('https://example.com/a')}b|c</a>`);
  assert.equal(render.mrkdwn('<javascript:alert(1)|click>'), 'click');
  assert.equal(render.mrkdwn('<https://user:secret@example.com/|sign in>'), 'sign in', 'a URL that carries credentials is not a link');
  assert.equal(render.markdown('[a](https://example.com/<@0>)', [{ kind: 'user', name: 'Dana' }]),
    '<p class="sk-p">a</p>', 'a URL with a token inside it is not a link');
  assert.equal(render.mrkdwn('<ftp://example.com/file>'), '&lt;ftp://example.com/file&gt;');
  assert.equal(render.mrkdwn('<!unknown^thing>'), '&lt;!unknown^thing&gt;');
  assert.equal(render.markdown('[a](https://example.com/x_(y)) [b](javascript:alert(1)) ![c](https://example.com/c.png)'),
    `<p class="sk-p">${link('https://example.com/x_(y)')}a</a> b ${link('https://example.com/c.png')}c</a></p>`);
  assert.equal(render.markdown('<https://example.com> <b>bold</b>'),
    `<p class="sk-p">${link('https://example.com/')}https://example.com</a> &lt;b&gt;bold&lt;/b&gt;</p>`);
  assert.equal(render.mrkdwn('<https://example.com/a|one> \uE0000\uE001'), `${link('https://example.com/a')}one</a> 0`,
    'text cannot forge the placeholder a token leaves behind');
  assert.equal(render.mrkdwn('see https://example.com/a_b. Then'), `see ${link('https://example.com/a_b')}https://example.com/a_b</a>. Then`);
});

test('mrkdwn and markdown keep their own emphasis rules', () => {
  assert.equal(render.mrkdwn('*bold* _it_ ~gone~ **not** 2*3*4 snake_case_name'), '<strong>bold</strong> <em>it</em> <s>gone</s> **not** 2*3*4 snake_case_name');
  assert.equal(render.markdown('**bold** *it* _it_ ~~gone~~ ***both*** snake_case_name \\*lit\\*'),
    '<p class="sk-p"><strong>bold</strong> <em>it</em> <em>it</em> <s>gone</s> <strong><em>both</em></strong> snake_case_name *lit*</p>');
  assert.equal(render.mrkdwn('&gt; quoted\n&gt; more\nafter'), '<blockquote class="sk-quote">quoted<br>more</blockquote>after');
  assert.equal(render.mrkdwn('a\n```\nx *y*\n```\nb'), 'a<pre class="sk-pre"><code>x *y*</code></pre>b');
  assert.equal(render.markdown('```js\nlet a;'), '<pre class="sk-pre"><code>let a;</code></pre>', 'a stream cut inside a fence still closes it');
});

test('a mention reads as its name, and never as an id', () => {
  const names = [{ kind: 'user', name: 'Dana Ruiz' }, { kind: 'channel', name: 'deal-desk' }, { kind: 'group', name: 'sprout' }];
  const chip = (text: string) => `<span class="sk-mention">${text}</span>`;
  assert.equal(render.mrkdwn('<@0> <@1> <@2> <@7>', names), `${chip('@Dana Ruiz')} ${chip('#deal-desk')} ${chip('@sprout')} ${chip('@someone')}`);
  assert.equal(render.mrkdwn('<@U0REQUESTER> <#C0PRIVATE01|plans> <!subteam^S0AGENTGRP1|@ops>', names),
    `${chip('@someone')} ${chip('#private-channel')} ${chip('@someone')}`);
  assert.equal(render.markdown('`<@0>` <!here>', names), `<p class="sk-p"><code class="sk-code">@Dana Ruiz</code> ${chip('@here')}</p>`);
  assert.equal(render.mrkdwn('@\u2060here'), '@\u2060here', 'a neutralized broadcast stays plain text');
});

test('a Slack date formats in the reader\'s zone, or keeps its fallback', () => {
  const at = Math.floor(NOW / 1000);
  const time = (text: string) => `<time class="sk-date" datetime="2026-12-10T22:14:00.000Z">${text}</time>`;
  assert.equal(render.mrkdwn(`<!date^${at}^{time}|22:14 UTC>`, [], RENDER_OPTIONS), time('10:14 PM'));
  assert.equal(render.mrkdwn(`<!date^${at}^{time}|22:14 UTC>`, [], { timeZone: 'America/Los_Angeles', now: NOW }), time('2:14 PM'));
  assert.equal(render.mrkdwn(`<!date^${at}^{date_short_pretty} at {time}|fallback>`, [], RENDER_OPTIONS), time('today at 10:14 PM'));
  assert.equal(render.mrkdwn(`<!date^${at}^{date_short_pretty}|fallback>`, [], { timeZone: 'UTC', now: NOW + 86_400_000 }), time('yesterday'));
  assert.equal(render.mrkdwn(`<!date^${at}^{date_long}|fallback>`, [], RENDER_OPTIONS), time('Thursday, December 10th, 2026'));
  assert.equal(render.mrkdwn(`<!date^${at}^{date_num} {ago}|Dec 10 &amp; on>`, [], RENDER_OPTIONS), time('Dec 10 &amp; on'));
  assert.equal(render.mrkdwn(`<!date^${at}^{time}|22:14 UTC>`, [], { timeZone: 'Not/AZone' }), time('22:14 UTC'));
  assert.equal(render.mrkdwn(`<!date^${at}^{constructor} {toString}|22:14 UTC>`, [], RENDER_OPTIONS), time('22:14 UTC'));
  assert.equal(render.plain(':key: :constructor: :toString: :unknown:'), '🔑 :constructor: :toString: :unknown:');
  const link = '<a class="sk-link" href="https://example.com/cal?a=1&amp;b=2" target="_blank" rel="noopener noreferrer">';
  assert.equal(render.mrkdwn(`<!date^${at}^{time}^https://example.com/cal?a=1&amp;b=2|22:14 UTC>`, [], RENDER_OPTIONS), `${link}${time('10:14 PM')}</a>`,
    'a date\'s link wraps the date and is not printed');
  assert.equal(render.mrkdwn(`<!date^${at}^{time}^javascript:alert(1)|22:14 UTC>`, [], RENDER_OPTIONS), time('10:14 PM'));
  assert.equal(render.markdown(`<!date^${at}^{time}^https://example.com/cal?a=1&amp;b=2>`, [], RENDER_OPTIONS), `<p class="sk-p">${link}${time('10:14 PM')}</a></p>`);
});

test('a reaction draws as its emoji, with or without a skin tone, and a workspace\'s own emoji draws as its name', () => {
  const drawn = (reactions: unknown) => render.message({ from: 'agent', reactions, names: [] }, RENDER_OPTIONS).match(/<div class="sk-reactions">.*?<\/div>/)?.[0];
  const chip = (glyph: string) => `<span class="sk-reaction">${glyph}</span>`;
  assert.equal(drawn(['eyes', 'merged', '+1::skin-tone-3', 'party-parrot::skin-tone-2', 7, null, 'wave']),
    `<div class="sk-reactions">${chip('👀')}${chip(':merged:')}${chip('👍')}${chip(':party-parrot:')}${chip('👋')}</div>`);
  assert.equal(drawn(['constructor', '__proto__', 'hasOwnProperty']), `<div class="sk-reactions">${chip(':constructor:')}${chip(':__proto__:')}</div>`,
    'a name an object inherits is a name like any other, and one that is not a reaction name draws nothing');
  assert.equal(drawn(['Not A Name', '<b>', 'toString', 'a'.repeat(65), '', ':eyes:']), undefined);
  assert.equal(render.plain(':+1::skin-tone-3: and :wave::skin-tone-6: and :unknown::skin-tone-2:'), '👍 and 👋 and :unknown::skin-tone-2:');
  assert.equal(render.mrkdwn('*:+1::skin-tone-2:*'), '<strong>👍</strong>');
});

test('text for an attribute names a mention, and a button\'s text is never a link', () => {
  const names = [{ kind: 'user', name: 'Dana Ruiz' }, { kind: 'channel', name: 'deal-desk' }];
  const plain = (text: string) => ({ type: 'plain_text', text });
  const html = render.message({ from: 'agent', names, blocks: [{ type: 'actions', elements: [
    {
      type: 'button', token: '0.elements.0', text: plain('Reassign'),
      confirm: { title: plain('Reassign?'), text: { type: 'mrkdwn', text: 'Hand this to <@0> in <@1> &amp; tell <@9>?' }, confirm: plain('Yes'), deny: plain('No') },
    },
    { type: 'button', text: { type: 'mrkdwn', text: '<https://evil.example|Open> https://evil.example/b' }, url: 'https://example.com/a' },
  ] }] }, RENDER_OPTIONS);
  assert.match(html, / data-sk-confirm-text="Hand this to @Dana Ruiz in #deal-desk &amp; tell @someone\?"/);
  assert.doesNotMatch(html, /&lt;@\d/);
  assert.equal(html.match(/<a /g)?.length, 1, 'the link button is one anchor');
  assert.match(html, /<a class="sk-btn" href="https:\/\/example.com\/a" target="_blank" rel="noopener noreferrer">&lt;https:\/\/evil.example\|Open&gt; https:\/\/evil.example\/b<\/a>/);
});

test('nesting past a fixed depth draws flat instead of exhausting the stack', () => {
  const quoted = render.markdown(`${'>'.repeat(8000)} deep`);
  assert.equal(quoted.match(/<blockquote/g)?.length, 8);
  assert.match(quoted, /<p class="sk-p">deep<\/p>/);
  assert.equal(render.markdown('> a\n> > b'), '<blockquote class="sk-quote"><p class="sk-p">a</p><blockquote class="sk-quote"><p class="sk-p">b</p></blockquote></blockquote>');

  let nested: unknown = { type: 'section', text: { type: 'plain_text', text: 'deep' } };
  for (let level = 0; level < 20_000; level += 1) nested = { type: 'container', title: { type: 'plain_text', text: 'Level' }, blocks: [nested] };
  const html = render.message({ from: 'agent', names: [], blocks: [nested] }, RENDER_OPTIONS);
  assert.equal(html.match(/sk-container-title/g)?.length, 8);
  assertAllowlisted(html, 'nested containers');
});

const plainText = (text: string) => ({ type: 'plain_text', text });
const FORM = {
  from: 'agent', sender: { name: 'Pipeline' }, names: [],
  blocks: [
    { type: 'input', label: plainText('Name'), element: { type: 'plain_text_input', token: '0.element', initial: 'Dana' } },
    { type: 'input', label: plainText('Notes'), element: { type: 'plain_text_input', token: '1.element', multiline: true } },
    { type: 'input', label: plainText('Seats'), element: { type: 'number_input', token: '2.element', initial: '3' } },
    { type: 'input', label: plainText('Stage'), element: { type: 'static_select', token: '3.element', placeholder: plainText('Choose'), options: [{ text: plainText('Open') }, { text: plainText('Won') }] } },
    { type: 'input', label: plainText('Owners'), element: { type: 'multi_static_select', token: '4.element', options: [{ text: plainText('Dana') }, { text: plainText('Sam') }, { text: plainText('Priya') }], initial: [0] } },
    { type: 'input', label: plainText('Send'), element: { type: 'checkboxes', token: '5.element', options: [{ text: plainText('Email') }, { text: plainText('Slack') }], initial: [0] } },
    { type: 'input', label: plainText('Day'), element: { type: 'datepicker', token: '6.element', initial: '2026-12-14' } },
    { type: 'container', title: plainText('How I counted'), collapsible: true, collapsed: true, blocks: [{ type: 'actions', elements: [{ type: 'button', token: '7.blocks.0.elements.0', text: plainText('Recount') }] }] },
    { type: 'container', title: plainText('Sources'), collapsible: true, blocks: [{ type: 'section', text: plainText('HubSpot') }] },
  ],
};

test('repaint leaves a node alone until its HTML changes, starting from what message() drew', () => {
  const message = { from: 'agent', sender: { name: 'Pipeline' }, markdown: 'Looking', streaming: true, names: [] };
  const node = new FakeDocument().mount(render.message(message, RENDER_OPTIONS));
  assert.equal(render.repaint(node, message, RENDER_OPTIONS), false, 'the first repaint of a node message() drew writes nothing');
  assert.equal(node.writes, 0);
  assert.equal(render.repaint(node, { ...message, markdown: 'Looking at four deals', streaming: undefined }, RENDER_OPTIONS), true);
  assert.equal(render.repaint(node, { ...message, markdown: 'Looking at four deals', streaming: undefined }, RENDER_OPTIONS), false);
  assert.equal(node.writes, 1);
  const person = { ...message, from: 'person' };
  assert.equal(render.repaint(node, person, RENDER_OPTIONS), true);
  assert.equal(new FakeDocument().mount(render.message(person, RENDER_OPTIONS)).className, node.className);
  assert.equal(render.repaint(new FakeDocument().mount(render.message(person, RENDER_OPTIONS)), person, RENDER_OPTIONS), false);

  const bare = new FakeDocument().mount('<div></div>');
  assert.equal(render.repaint(bare, message, RENDER_OPTIONS), true, 'a node nothing drew is drawn');
  assert.equal(render.repaint(bare, message, RENDER_OPTIONS), false);
});

test('a repaint keeps what the viewer typed and chose, which sections are open, and where the focus is', () => {
  const document = new FakeDocument();
  const node = document.mount(render.message(FORM, RENDER_OPTIONS));
  const state = () => ({
    name: node.control('0.element').value,
    notes: node.control('1.element').value,
    seats: node.control('2.element').value,
    stage: node.control('3.element').options.filter((option) => option.selected).map((option) => option.value),
    owners: node.control('4.element').options.filter((option) => option.selected).map((option) => option.value),
    send: node.control('5.element').querySelectorAll('input').filter((box) => box.checked).map((box) => box.value),
    day: node.control('6.element').value,
    open: node.querySelectorAll('details').map((details) => details.open),
  });
  assert.deepEqual(state(), { name: 'Dana', notes: '', seats: '3', stage: [''], owners: ['0'], send: ['0'], day: '2026-12-14', open: [false, true] });

  node.control('0.element').value = 'Dana Ruiz';
  node.control('1.element').value = 'two\nlines';
  const [placeholder, , won] = node.control('3.element').options;
  placeholder!.selected = false;
  won!.selected = true;
  node.control('4.element').options[0]!.selected = false;
  node.control('4.element').options[2]!.selected = true;
  const [email, slack] = node.control('5.element').querySelectorAll('input');
  email!.checked = false;
  slack!.checked = true;
  const [counted, sources] = node.querySelectorAll('details');
  counted!.open = true;
  sources!.open = false;
  node.control('0.element').focus();
  node.control('0.element').setSelectionRange(2, 4);
  const edited = { name: 'Dana Ruiz', notes: 'two\nlines', seats: '3', stage: ['1'], owners: ['2'], send: ['1'], day: '2026-12-14', open: [true, false] };
  assert.deepEqual(state(), edited);

  const before = node.control('0.element');
  assert.equal(render.repaint(node, { ...FORM, reactions: ['eyes'] }, RENDER_OPTIONS), true);
  assert.equal(node.querySelectorAll('span').some((span) => span.className === 'sk-reaction'), true, 'the reaction is drawn');
  assert.notEqual(node.control('0.element'), before, 'the message was redrawn');
  assert.deepEqual(state(), edited);
  assert.equal(document.activeElement, node.control('0.element'));
  assert.deepEqual([node.control('0.element').selectionStart, node.control('0.element').selectionEnd], [2, 4]);

  node.control('2.element').value = '5';
  node.control('2.element').focus();
  assert.equal(render.repaint(node, { ...FORM, reactions: ['eyes', 'tada'] }, RENDER_OPTIONS), true);
  assert.equal(document.activeElement, node.control('2.element'), 'a field with no caret still takes the focus back');
  const [, summary] = node.querySelectorAll('summary');
  summary!.focus();
  assert.equal(render.repaint(node, { ...FORM, reactions: ['tada'] }, RENDER_OPTIONS), true);
  assert.equal(document.activeElement, node.querySelectorAll('summary')[1]);
  assert.deepEqual(state(), { ...edited, seats: '5' });
});

test('a repaint returns a value only to the control it was entered in', () => {
  const document = new FakeDocument();
  const node = document.mount(render.message(FORM, RENDER_OPTIONS));
  node.control('0.element').value = 'Dana Ruiz';
  node.control('5.element').querySelectorAll('input')[1]!.checked = true;
  const blocks = FORM.blocks.map((block, index) => (
    index === 2 ? { ...block, element: { ...block.element, initial: '8' } }
      : index === 6 ? { ...block, element: { ...block.element, initial: '2026-12-21' } } : block));
  assert.equal(render.repaint(node, { ...FORM, blocks }, RENDER_OPTIONS), true);
  assert.equal(node.control('0.element').value, 'Dana Ruiz');
  assert.equal(node.control('2.element').value, '8', 'a field the viewer left alone takes its new starting value');
  assert.equal(node.control('6.element').value, '2026-12-21');

  node.control('0.element').focus();
  const next = [
    { type: 'input', label: plainText('Email'), element: { type: 'plain_text_input', token: '0.element' } },
    ...FORM.blocks.slice(1, 5),
    { type: 'input', label: plainText('Send'), element: { type: 'checkboxes', token: '5.element', options: [{ text: plainText('Email') }, { text: plainText('Slack') }, { text: plainText('SMS') }] } },
  ];
  assert.equal(render.repaint(node, { ...FORM, blocks: next }, RENDER_OPTIONS), true);
  assert.equal(node.control('0.element').value, '', 'another field at the same place starts empty');
  assert.deepEqual(node.control('5.element').querySelectorAll('input').map((box) => box.checked), [false, false, false]);
  assert.equal(render.repaint(node, { from: 'agent', names: [], text: plainText('Saved.') }, RENDER_OPTIONS), true);
  assert.equal(document.activeElement, null);
});

const owners = (names: string[], type = 'multi_users_select') => ({
  from: 'agent', sender: { name: 'Pipeline' }, names: [],
  blocks: [
    { type: 'input', label: plainText('Owner'), element: { type, token: '0.element', options: names.map((name) => ({ text: plainText(name) })) } },
    { type: 'input', label: plainText('Tell'), element: { type: 'checkboxes', token: '1.element', options: names.map((name) => ({ text: plainText(name) })) } },
  ],
});

test('a repaint keeps a choice by what it reads as, wherever the redraw puts it', () => {
  const node = new FakeDocument().mount(render.message(owners(['Dana', 'Sam', 'Dana']), RENDER_OPTIONS));
  const state = () => ({
    owner: node.control('0.element').options.filter((option) => option.selected).map((option) => `${option.value} ${option.text}`),
    tell: node.control('1.element').querySelectorAll('input').filter((box) => box.checked).map((box) => `${box.value} ${box.parentNode!.textContent}`),
  });
  node.control('0.element').options[0]!.selected = true;
  node.control('1.element').querySelectorAll('input')[2]!.checked = true;
  assert.deepEqual(state(), { owner: ['0 Dana'], tell: ['2 Dana'] });

  assert.equal(render.repaint(node, owners(['Sam', 'Dana', 'Dana']), RENDER_OPTIONS), true);
  assert.deepEqual(state(), { owner: ['1 Dana'], tell: ['2 Dana'] }, 'the first Dana and the second Dana are still the ones chosen');

  const single = new FakeDocument().mount(render.message(owners(['Dana', 'Sam'], 'users_select'), RENDER_OPTIONS));
  const [placeholder, dana] = single.control('0.element').options;
  placeholder!.selected = false;
  dana!.selected = true;
  assert.equal(render.repaint(single, owners(['Sam', 'Dana'], 'users_select'), RENDER_OPTIONS), true);
  assert.deepEqual(single.control('0.element').options.filter((option) => option.selected).map((option) => option.text), ['Dana']);
  assert.equal(render.repaint(single, owners(['Sam', 'Dana', 'Priya'], 'users_select'), RENDER_OPTIONS), true);
  assert.deepEqual(single.control('0.element').options.filter((option) => option.selected).map((option) => option.text), [''],
    'a control with other options is another control');
});

test('a repaint keeps a tick on the option it was given to when another option reads as the same text', () => {
  const kept = (first: object, second: object) => {
    const checks = (options: object[]) => ({
      from: 'agent', sender: { name: 'Pipeline' }, names: [],
      blocks: [{ type: 'actions', elements: [{ type: 'checkboxes', token: '0.elements.0', options }] }],
    });
    const node = new FakeDocument().mount(render.message(checks([first, second]), RENDER_OPTIONS));
    const boxes = () => node.control('0.elements.0').querySelectorAll('input');
    assert.equal(boxes()[0]!.parentNode!.textContent, boxes()[1]!.parentNode!.textContent, 'the two options read as the same text');
    boxes()[0]!.checked = true;
    assert.equal(render.repaint(node, checks([second, first]), RENDER_OPTIONS), true);
    return boxes().map((box) => box.checked);
  };
  const mrkdwn = (text: string) => ({ type: 'mrkdwn', text });
  assert.deepEqual(kept({ text: mrkdwn('Keep *all* records') }, { text: mrkdwn('Keep ~all~ records') }), [false, true],
    'two options that differ only in markup');
  assert.deepEqual(kept({ text: plainText('Send to'), description: plainText('gether later') }, { text: plainText('Send together'), description: plainText(' later') }),
    [false, true], 'two options that split their text and description differently');
});

test('a repaint returns a draft only to a control the display model defines the same way', () => {
  const note = (element: object) => ({
    from: 'agent', sender: { name: 'Pipeline' }, names: [],
    blocks: [{ type: 'input', label: plainText('Note'), element: { type: 'plain_text_input', token: '0.element', ...element } }],
  });
  const drafted = (first: object, second: object) => {
    const node = new FakeDocument().mount(render.message(note(first), RENDER_OPTIONS));
    node.control('0.element').value = 'first draft';
    assert.equal(render.repaint(node, { ...note(second), reactions: ['eyes'] }, RENDER_OPTIONS), true);
    return node.control('0.element').value;
  };
  assert.equal(drafted({}, {}), 'first draft');
  assert.equal(drafted({ initial: 'first default' }, { initial: 'second default' }), 'second default');
  assert.equal(drafted({}, { initial: 'second default' }), 'second default');
  assert.equal(drafted({ max_length: 80 }, { max_length: 20 }), '');
  assert.equal(drafted({ placeholder: plainText('Why') }, { placeholder: plainText('Why') }), 'first draft');
});

test('a repaint restores a large selection reading each choice a fixed number of times', () => {
  const names = Array.from({ length: 20_000 }, (_, index) => `User ${index}`);
  const node = new FakeDocument().mount(render.message(owners(names), RENDER_OPTIONS));
  for (const option of node.control('0.element').options) option.selected = true;
  const read = FakeElement.prototype.getAttribute;
  let choiceReads = 0;
  FakeElement.prototype.getAttribute = function (this: FakeElement, name: string) {
    if (name === 'data-sk-choice') choiceReads += 1;
    return read.call(this, name);
  };
  try {
    assert.equal(render.repaint(node, { ...owners(names), reactions: ['eyes'] }, RENDER_OPTIONS), true);
  } finally {
    FakeElement.prototype.getAttribute = read;
  }
  assert.equal(node.control('0.element').options.filter((option) => option.selected).length, names.length);
  assert.ok(choiceReads <= 3 * names.length, `a repaint read ${choiceReads} choices for ${names.length} options: once to keep and once to restore each, not once per pair`);
});

test('a control carries the sealed token the chat routes send, and refuses one unsafe in an attribute', () => {
  const sealed = '9f3b1c7e0a5d42e8b6c1f0a7d3e9b2c4a1f6e8d0b3c5a7e9';
  const card = (token: string) => render.message({
    from: 'agent', names: [],
    blocks: [{ type: 'actions', elements: [{ type: 'button', token, text: { type: 'plain_text', text: 'Approve' }, style: 'primary' }] }],
  }, RENDER_OPTIONS);
  const drawn = card(sealed);
  assert.match(drawn, new RegExp(`data-sk-control="${sealed}"`));
  assert.doesNotMatch(drawn, / disabled>/);
  assert.match(card('0.elements.0'), /data-sk-control="0\.elements\.0"/);
  for (const unsafe of ['a"b', 'a b', '<x>', '', '__proto__', 'constructor', 'ABCDEF0123456789AB', 'abc123', 'f'.repeat(1025)]) {
    const refused = card(unsafe);
    assert.doesNotMatch(refused, /data-sk-control/, JSON.stringify(unsafe));
    assert.match(refused, / disabled>/);
  }
});
