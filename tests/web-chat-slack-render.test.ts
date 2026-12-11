import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';

import { displayMessage } from '../src/web-chat/display-model.ts';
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
  div: ['role'], span: ['aria-hidden'], p: [], br: [], hr: [], h3: [], strong: [], em: [], s: [], code: [], pre: [], blockquote: [],
  ul: [], ol: ['start'], li: [], table: [], thead: [], tbody: [], tr: [], caption: [], th: ['scope', 'colspan'], td: [],
  figure: [], figcaption: [], progress: ['max', 'value'], time: ['datetime'], details: ['open'], summary: [],
  a: ['href', 'target', 'rel'], img: ['src', 'alt'], label: [],
  button: ['type', 'disabled', 'aria-label', 'data-sk-control', 'data-sk-confirm-title', 'data-sk-confirm-text',
    'data-sk-confirm-ok', 'data-sk-confirm-cancel', 'data-sk-confirm-style'],
  select: ['multiple', 'aria-label', 'data-sk-control'], option: ['value', 'disabled', 'hidden', 'selected'],
  fieldset: ['aria-label', 'data-sk-control'],
  input: ['type', 'value', 'checked', 'disabled', 'placeholder', 'maxlength', 'step', 'aria-label', 'data-sk-control'],
  textarea: ['rows', 'placeholder', 'maxlength', 'aria-label', 'data-sk-control'],
};
const VALUES: Record<string, RegExp> = {
  class: /^sk-[a-z0-9_-]+( sk-[a-z0-9_-]+)*$/,
  href: /^(https?:\/\/|mailto:)/,
  src: /^https?:\/\//,
  target: /^_blank$/,
  rel: /^noopener noreferrer$/,
  type: /^(button|checkbox|text|number|email|url|date|time|datetime-local)$/,
  role: /^status$/,
  'data-sk-control': /^\d+(\.[a-z_]+|\.\d+)*$/,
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

test('the allowlist scan itself refuses what it must', () => {
  for (const html of [
    '<script>alert(1)</script>',
    '<img src="https://example.com/x.png" onerror="alert(1)">',
    '<a href="javascript:alert(1)">x</a>',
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
});

test('repaint writes one message node, and only when its HTML changed', () => {
  const message = { from: 'agent', sender: { name: 'Pipeline' }, markdown: 'Looking', streaming: true, names: [] };
  let writes = 0;
  const node = {
    html: '',
    className: '',
    set innerHTML(value: string) { writes += 1; this.html = value; },
    get innerHTML() { return this.html; },
  };
  assert.equal(render.repaint(node, message, RENDER_OPTIONS), true);
  assert.equal(render.repaint(node, message, RENDER_OPTIONS), false);
  assert.equal(writes, 1, 'an unchanged message leaves the node, and anything typed in it, alone');
  assert.equal(`<div class="${node.className}">${node.html}</div>`, render.message(message, RENDER_OPTIONS));
  assert.equal(render.repaint(node, { ...message, markdown: 'Looking at four deals', streaming: undefined }, RENDER_OPTIONS), true);
  assert.equal(writes, 2);
  assert.match(node.html, /Looking at four deals/);
  assert.doesNotMatch(node.html, /sk-streaming/);
});
