import assert from 'node:assert/strict';
import { test } from 'node:test';

import { ADMIN_UI_WEB_CHAT_STYLESHEET_PATH } from '../src/admin/ui-assets.ts';
import { renderAdminPage } from '../src/admin/page.ts';
import { agentMessage, FakeChatApi } from './helpers/web-chat-api.ts';
import type { FakeElement } from './helpers/web-chat-dom.ts';
import { BACKOFF_MS, harness, NOTICE_MS, PIPELINE, settle } from './helpers/web-chat-panel.ts';

const PRIVACY = 'Only you can see this chat in Admin. It isn’t posted to Slack.';

const BUTTONS = [{
  type: 'actions',
  elements: [
    { type: 'button', text: { type: 'plain_text', text: 'Approve' }, style: 'primary', token: '0.elements.0' },
    {
      type: 'button', text: { type: 'plain_text', text: 'Discard' }, token: '0.elements.1',
      confirm: {
        title: { type: 'plain_text', text: 'Discard this schedule?' }, text: { type: 'plain_text', text: 'It will not be added.' },
        confirm: { type: 'plain_text', text: 'Discard' }, deny: { type: 'plain_text', text: 'Keep' },
      },
    },
    { type: 'button', text: { type: 'plain_text', text: 'Open HubSpot' }, url: 'https://app.hubspot.com/deals' },
    {
      type: 'static_select', token: '0.elements.3', placeholder: { type: 'plain_text', text: 'Pick a day' },
      options: [{ text: { type: 'plain_text', text: 'Monday' } }, { text: { type: 'plain_text', text: 'Friday' } }],
    },
  ],
}];

test('the shell loads the panel after the renderer and before the application', () => {
  const html = renderAdminPage();
  const scripts = [...html.matchAll(/<script src="\/(admin-ui\/[a-z-]+\.js)\?v=/g)].map(([, path]) => path);
  assert.deepEqual(scripts, ['admin-ui/slack-render.js', 'admin-ui/web-chat.js', 'admin-ui/triggers.js', 'admin-ui/admin.js']);
  assert.match(html, new RegExp(`<link rel="stylesheet" href="/${ADMIN_UI_WEB_CHAT_STYLESHEET_PATH}\\?v=`));
});

test('the Chat button shows only once the availability route says the viewer may chat', async () => {
  const chat = harness();
  chat.admin.render();
  assert.equal(chat.toggle(), null, 'no button before the answer');
  await settle();
  assert.equal(chat.server.calls('GET', '/availability').length, 1);
  assert.equal(chat.toggle()?.textContent, 'Chat');
  assert.equal(chat.toggle()?.getAttribute('aria-expanded'), 'false');

  chat.admin.render();
  await settle();
  assert.equal(chat.server.calls('GET', '/availability').length, 1, 'a re-render of the same Agent asks nothing');

  const refused = harness();
  refused.server.available = false;
  refused.admin.render();
  await settle();
  assert.equal(refused.toggle(), null);

  const missing = harness(new FakeChatApi('agent_other'));
  missing.admin.render();
  await settle();
  assert.equal(missing.toggle(), null, 'a deployment without the routes shows no button');
});

test('an open panel greets with the Agent, three starters and the privacy line, and the page stays beside it', async () => {
  const chat = harness();
  await chat.open();
  assert.equal(chat.part('panel').hidden, false);
  assert.equal(chat.document.documentElement.getAttribute('data-web-chat'), 'docked');
  assert.equal(chat.toggle()?.getAttribute('aria-expanded'), 'true');
  assert.equal(chat.part('title').textContent, 'Pipeline');
  assert.match(chat.panelText(), /Chat with Pipeline/);
  assert.equal(chat.document.body.querySelectorAll('.wc-starter').length, 3);
  assert.ok(chat.panelText().includes(PRIVACY));
  assert.equal(chat.document.activeElement, chat.part('input'));
  assert.equal(chat.part('input').getAttribute('placeholder'), 'Message Pipeline');

  chat.find('[data-wc="expand"]').dispatch('click');
  assert.equal(chat.document.documentElement.getAttribute('data-web-chat'), 'expanded');
  chat.find('[data-wc="close"]').dispatch('click');
  assert.equal(chat.part('panel').hidden, true);
  assert.equal(chat.document.documentElement.getAttribute('data-web-chat'), null);
  assert.equal(chat.timers.size, 0, 'a closed panel polls nothing');
});

test('Enter sends, the panel polls each second while the turn runs, and draws the reply as Slack would', async () => {
  const chat = harness();
  await chat.open();
  await chat.type('First line', 'Enter', true);
  assert.equal(chat.server.calls('POST', '/messages').length, 0, 'Shift+Enter is a newline');

  await chat.type('Which deals are quiet?');
  const [sent] = chat.server.calls('POST', '/messages');
  assert.deepEqual(sent!.body, { conversation: chat.server.handle, text: 'Which deals are quiet?' });
  assert.match(sent!.key!, /^client-key-/);
  assert.equal(sent!.contentType, 'application/json');
  assert.equal(chat.part('input').value, '');
  assert.equal(chat.messages().length, 1);
  assert.equal(chat.messages()[0]!.className, 'sk-msg sk-msg-person');
  assert.equal(chat.part('pending').children.length, 0, 'the sent bubble gives way to the stored message');
  assert.equal(chat.document.body.querySelectorAll('.wc-starter').length, 0);

  chat.server.status = 'Checking HubSpot…';
  assert.equal(await chat.poll(), 1000);
  assert.match(chat.part('status').textContent, /Checking HubSpot…/);
  assert.equal(chat.part('stop').hidden, false);

  chat.server.say(agentMessage({ markdown: 'Four open deals are *quiet*.' }));
  chat.server.finish();
  assert.equal(await chat.poll(), 1000);
  assert.equal(chat.messages().length, 2);
  assert.equal(chat.messages()[1]!.className, 'sk-msg sk-msg-agent');
  assert.match(chat.messages()[1]!.textContent, /Four open deals/);
  assert.equal(chat.part('status').textContent, '');
  assert.equal(chat.part('stop').hidden, true);
  assert.equal(await chat.poll(), 15000, 'an idle panel rereads every 15 seconds');

  const reads = chat.reads();
  assert.equal(reads[0]!.query.since, undefined, 'the first read asks for the latest page');
  assert.equal(reads.at(-1)!.query.conversation, chat.server.handle);
  assert.equal(Number(reads.at(-1)!.query.since) > 0, true, 'later reads ask only for what changed');
});

test('the panel stops polling while the page is hidden and rereads on return and on focus', async () => {
  const chat = harness();
  await chat.open();
  chat.document.hidden = true;
  await chat.poll();
  assert.equal(chat.timers.size, 0, 'a read that ends on a hidden page schedules no other');
  const before = chat.reads().length;
  await chat.setHidden(false);
  assert.equal(chat.reads().length, before + 1);
  await chat.setHidden(true);
  assert.equal(chat.timers.size, 0);
  await chat.setHidden(false);
  assert.equal(chat.reads().length, before + 2);
  await chat.focusWindow();
  assert.equal(chat.reads().length, before + 3);
  assert.equal(chat.timers.size, 1);

  await chat.setHidden(true);
  chat.document.hidden = false;
  chat.document.listeners.get('visibilitychange')!.forEach((listener) => listener({} as never));
  await chat.focusWindow();
  assert.equal(chat.reads().length, before + 4, 'the two events of one return make one read');
});

test('Stop shows only while a turn runs and posts the stop route for this conversation', async () => {
  const chat = harness();
  await chat.open();
  assert.equal(chat.part('stop').hidden, true);
  await chat.type('Draft the weekly summary');
  assert.equal(chat.part('stop').hidden, false);
  chat.part('stop').dispatch('click');
  await settle();
  const [stop] = chat.server.calls('POST', '/stop');
  assert.deepEqual(stop!.body, { conversation: chat.server.handle });
  assert.ok(stop!.key);
  assert.equal(chat.part('stop').hidden, true);
});

test('New chat asks first, then clears the transcript and moves to the handle the server returns', async () => {
  const chat = harness();
  chat.server.say(agentMessage({ markdown: 'Earlier answer.' }));
  await chat.open();
  const first = chat.server.handle;
  chat.part('new').dispatch('click');
  const dialog = chat.find('[role="dialog"]');
  assert.match(dialog.textContent, /Start a new chat\?/);
  assert.match(dialog.textContent, /This clears the current chat\. Changes already saved to the Agent stay\./);
  chat.find('[data-wc="dialog-cancel"]').dispatch('click');
  assert.equal(chat.document.querySelector('[role="dialog"]'), null);
  assert.equal(chat.server.calls('POST', '/new').length, 0);
  assert.equal(chat.messages().length, 1);

  chat.part('new').dispatch('click');
  chat.find('[role="dialog"]').dispatch('submit');
  await settle();
  assert.deepEqual(chat.server.calls('POST', '/new')[0]!.body, { conversation: first });
  assert.notEqual(chat.server.handle, first);
  assert.equal(chat.messages().length, 0);
  assert.match(chat.panelText(), /Chat with Pipeline/);
  assert.equal(chat.reads().at(-1)!.query.conversation, chat.server.handle);
});

test('a conversation replaced from another tab switches the panel to the live handle', async () => {
  const chat = harness();
  chat.server.say(agentMessage({ markdown: 'From the old chat.' }));
  await chat.open();
  chat.server.replace();
  chat.server.say(agentMessage({ markdown: 'From the new chat.' }));
  await chat.poll();
  assert.equal(chat.messages().length, 1);
  assert.match(chat.messages()[0]!.textContent, /From the new chat/);
  assert.equal(chat.reads().at(-1)!.query.conversation, chat.server.handle);
  assert.equal(chat.reads().at(-1)!.query.since, undefined);
  assert.match(chat.part('notice').textContent, /started over in another tab/);
  await chat.after(NOTICE_MS);
  assert.equal(chat.part('notice').hidden, true, 'the notice leaves by itself');
});

test('a press names the message, the revision its control was drawn for, the token and the choice', async () => {
  const chat = harness();
  const key = chat.server.say(agentMessage({ blocks: BUTTONS }));
  await chat.open();
  const [message] = chat.messages();
  const revision = chat.reads()[0] && 1;

  message!.control('0.elements.0').dispatch('click');
  await settle();
  assert.deepEqual(chat.server.calls('POST', '/press')[0]!.body, {
    conversation: chat.server.handle, message: key, messageRevision: revision, control: '0.elements.0',
  });
  assert.ok(chat.server.calls('POST', '/press')[0]!.key);

  const link = message!.querySelectorAll('a')[0]!;
  assert.equal(link.getAttribute('target'), '_blank');
  link.dispatch('click');
  await settle();
  assert.equal(chat.server.calls('POST', '/press').length, 1, 'a link button only opens its link');

  message!.control('0.elements.1').dispatch('click');
  const dialog = chat.find('[role="dialog"]');
  assert.match(dialog.textContent, /Discard this schedule\?.*It will not be added\..*Keep.*Discard/);
  assert.equal(chat.server.calls('POST', '/press').length, 1, 'nothing is pressed before the confirmation');
  dialog.dispatch('submit');
  await settle();
  assert.equal(chat.server.calls('POST', '/press')[1]!.body.control, '0.elements.1');

  const select = message!.control('0.elements.3');
  select.options[2]!.selected = true;
  select.dispatch('change');
  await settle();
  const picked = chat.server.calls('POST', '/press')[2]!.body;
  assert.equal(picked.control, '0.elements.3');
  assert.equal(picked.choice, 1);
  assert.deepEqual(picked.values, { '0.elements.3': 1 });
});

test('a press on a control that changed is refused, and the panel rereads and repaints the message', async () => {
  const chat = harness();
  const key = chat.server.say(agentMessage({ blocks: BUTTONS }));
  await chat.open();
  const [message] = chat.messages();
  chat.server.edit(key, agentMessage({ markdown: 'Approved by Dana.' }));

  message!.control('0.elements.0').dispatch('click');
  await settle();
  assert.equal(chat.server.calls('POST', '/press')[0]!.body.messageRevision, 1);
  assert.equal(chat.messages()[0], message, 'the same node is repainted');
  assert.match(message!.textContent, /Approved by Dana/);
  assert.equal(message!.querySelectorAll('button').length, 0);
  assert.match(chat.part('notice').textContent, /That changed/);
  assert.equal(chat.part('notice').hidden, false);
  await chat.after(NOTICE_MS);
  assert.equal(chat.part('notice').hidden, true, 'the notice leaves by itself');
});

test('a modal submit sends what was entered, and field errors show beside their fields with the modal open', async () => {
  const chat = harness();
  await chat.open();
  chat.server.modal = {
    key: 'opaque-modal-1-77ab31d0', revision: 4, token: 'submit',
    title: { type: 'plain_text', text: 'New schedule' }, submit: { type: 'plain_text', text: 'Save' },
    blocks: [{ type: 'input', label: { type: 'plain_text', text: 'Time' }, element: { type: 'plain_text_input', token: '0.element' } }],
    names: [],
  };
  chat.server.pressAnswer = (body) => ((body.values as Record<string, string>)['0.element'] === '25:00'
    ? { errors: { '0.element': 'Use a time like 9:00 AM.' } }
    : undefined);
  await chat.poll();
  const dialog = chat.find('[role="dialog"]');
  assert.match(dialog.textContent, /New schedule.*Time.*Save/);
  const field = dialog.querySelectorAll('[data-sk-control]')[0]!;
  field.value = '25:00';

  dialog.dispatch('submit');
  await settle();
  assert.deepEqual(chat.server.calls('POST', '/press')[0]!.body, {
    conversation: chat.server.handle, message: 'opaque-modal-1-77ab31d0', messageRevision: 4, control: 'submit', values: { '0.element': '25:00' },
  });
  assert.equal(chat.find('[role="dialog"]'), dialog, 'the modal stays open');
  assert.equal(chat.find('.field-error').textContent, 'Use a time like 9:00 AM.');
  assert.equal(field.nextSibling, chat.find('.field-error'));
  assert.equal(field.value, '25:00');

  await chat.poll();
  assert.equal(field.value, '25:00', 'a poll keeps what was typed in the modal');

  field.value = '9:00 AM';
  dialog.dispatch('submit');
  assert.equal(chat.find('[data-wc-part="dialog-ok"]').disabled, true, 'Submit waits for its answer');
  dialog.dispatch('submit');
  await settle();
  assert.equal(chat.server.calls('POST', '/press').length, 2, 'a second Submit while the first is out sends nothing');
  assert.equal(chat.document.querySelector('[role="dialog"]'), null);
  await chat.poll();
  assert.equal(chat.document.querySelector('[role="dialog"]'), null);
});

test('a read that says the Agent changed asks Admin to reread it, once', async () => {
  const chat = harness();
  await chat.open();
  assert.deepEqual(chat.changedAgents, []);
  chat.server.changeAgent();
  await chat.poll();
  assert.deepEqual(chat.changedAgents, [PIPELINE.id]);
  await chat.poll();
  assert.deepEqual(chat.changedAgents, [PIPELINE.id]);
});

test('the draft, the focus and the scroll position survive an Admin re-render and a message repaint', async () => {
  const chat = harness();
  const settled = chat.server.say(agentMessage({ markdown: 'An earlier answer.' }));
  const streaming = chat.server.say(agentMessage({ markdown: 'Four open', streaming: true }));
  await chat.open();
  const input = chat.part('input');
  const body = chat.part('body');
  const [first, second] = chat.messages();
  input.value = 'a half-written question';
  input.focus();
  input.setSelectionRange(6, 6);
  body.scrollHeight = 2000;
  body.clientHeight = 600;
  body.scrollTop = 300;
  const writes = { first: first!.writes, second: second!.writes };

  chat.admin.render();
  chat.admin.render();
  await settle();
  assert.equal(chat.part('input'), input, 'Admin replaced #app, not the panel');
  assert.equal(input.value, 'a half-written question');
  assert.equal(chat.document.activeElement, input);
  assert.equal(input.selectionStart, 6);
  assert.equal(body.scrollTop, 300);
  assert.deepEqual(chat.messages(), [first, second]);

  chat.server.edit(streaming, agentMessage({ markdown: 'Four open deals are quiet.' }));
  await chat.poll();
  assert.deepEqual(chat.messages(), [first, second]);
  assert.equal(first!.writes, writes.first, 'an unchanged message is not redrawn');
  assert.equal(second!.writes, writes.second + 1);
  assert.match(second!.textContent, /Four open deals are quiet/);
  assert.equal(input.value, 'a half-written question');
  assert.equal(chat.document.activeElement, input);
  assert.equal(body.scrollTop, 300, 'a reader who scrolled up stays where they were');

  body.scrollTop = 1380;
  chat.server.remove(settled);
  chat.server.say(agentMessage({ markdown: 'One more.' }));
  await chat.poll();
  assert.equal(body.scrollTop, 1400, 'a reader near the bottom follows new messages');
  assert.deepEqual(chat.messages().map((node) => node === second), [true, false], 'the deleted message is gone');
});

const FIVE = ['one', 'two', 'three', 'four', 'five'];

function texts(chat: ReturnType<typeof harness>): string[] {
  return chat.messages().map((node) => node.querySelectorAll('.sk-markdown')[0]!.textContent);
}

function olderReads(chat: ReturnType<typeof harness>): number {
  return chat.reads().filter((read) => read.query.before !== undefined).length;
}

test('scrolling to the top of a full panel loads the older page above what is shown', async () => {
  const chat = harness();
  chat.server.pageSize = 2;
  for (const text of FIVE) chat.server.say(agentMessage({ markdown: text }));
  const body = await chat.openSized(600, 400);
  assert.deepEqual(texts(chat), ['four', 'five']);
  assert.equal(olderReads(chat), 0, 'a full panel asks for nothing until its top is in view');

  body.scrollTop = 0;
  body.dispatch('scroll');
  await settle();
  assert.deepEqual(texts(chat), ['two', 'three', 'four', 'five']);
  assert.equal(chat.reads().at(-1)!.query.before, '3');
  assert.equal(body.scrollTop, 800, 'the reader stays on the message they were reading');
  body.scrollTop = 0;
  body.dispatch('scroll');
  await settle();
  assert.deepEqual(texts(chat), FIVE);
  body.dispatch('scroll');
  await settle();
  assert.equal(olderReads(chat), 2, 'no page is left to ask for');
});

test('a first page too short to scroll loads older pages until the panel fills', async () => {
  const chat = harness();
  chat.server.pageSize = 2;
  for (const text of FIVE) chat.server.say(agentMessage({ markdown: text }));
  await chat.openSized(600, 250);
  assert.deepEqual(texts(chat), ['two', 'three', 'four', 'five'], 'two messages left room, four fill the panel');
  assert.equal(olderReads(chat), 1);

  const short = harness();
  short.server.pageSize = 2;
  for (const text of FIVE) short.server.say(agentMessage({ markdown: text }));
  await short.openSized(600, 100);
  assert.deepEqual(texts(short), FIVE, 'every page loads when all of them fit');
});

test('an older page that fails is not asked for again by scrolling, only by Try again', async () => {
  const server = new FakeChatApi(PIPELINE.id);
  const chat = harness(server);
  server.pageSize = 2;
  for (const text of FIVE) server.say(agentMessage({ markdown: text }));
  const answer = server.fetch;
  let refused = 0;
  // A panel that asks again at once would ask without end, so the fourth request is left unanswered.
  server.fetch = (url, options) => {
    if (!url.includes('before=')) return answer(url, options);
    refused += 1;
    return refused > 3 ? new Promise(() => {}) : Promise.reject(new TypeError('Failed to fetch'));
  };
  const body = await chat.openSized(600, 100);
  assert.equal(refused, 1, 'the page that failed is not asked for again at once');
  assert.match(chat.part('notice').textContent, /Couldn’t load earlier messages\./);
  const asked = server.requests.length;

  body.dispatch('scroll');
  body.dispatch('scroll');
  await chat.poll();
  assert.equal(server.requests.length, asked + 1, 'only the poll went out');
  assert.match(chat.part('notice').textContent, /Couldn’t load earlier messages\./);

  server.fetch = answer;
  chat.part('retry').dispatch('click');
  await settle();
  assert.deepEqual(texts(chat), FIVE);
  assert.equal(chat.part('notice').hidden, true);
});

test('a viewer who may no longer chat loses the panel and the button', async () => {
  const chat = harness();
  await chat.open();
  chat.server.refusal = { status: 403, error: 'chat_unavailable' };
  await chat.poll();
  assert.equal(chat.part('panel').hidden, true);
  assert.equal(chat.toggle(), null);
  assert.equal(chat.timers.size, 0);
});

test('a deployment that is not ready says so, and recovers when it is', async () => {
  const chat = harness();
  await chat.open();
  chat.server.refusal = { status: 503, error: 'chat_not_ready' };
  await chat.poll();
  assert.match(chat.panelText(), /Chat isn’t ready on this deployment yet\./);
  assert.equal(chat.part('send').disabled, true);
  chat.server.refusal = undefined;
  assert.equal(await chat.poll(), 15000);
  assert.doesNotMatch(chat.panelText(), /isn’t ready/);
  assert.equal(chat.part('send').disabled, false);
});

test('a failed read offers a retry, and a send nothing answers is retried, then returns the draft and waits for Try again', async () => {
  const chat = harness();
  await chat.open();
  chat.server.refusal = 'network';
  await chat.poll();
  assert.equal(chat.part('notice').hidden, false);
  assert.match(chat.part('notice').textContent, /Can’t reach Chickpea right now\./);
  chat.server.refusal = undefined;
  chat.part('retry').dispatch('click');
  await settle();
  assert.equal(chat.part('notice').hidden, true);

  chat.server.refusal = 'network';
  await chat.type('Post the list on Monday');
  assert.equal(chat.part('input').value, '', 'the draft is not handed back while the send is still being tried');
  assert.equal(chat.part('pending').children.length, 1);
  assert.equal(chat.part('notice').hidden, true);
  await chat.giveUp();
  assert.equal(chat.part('input').value, 'Post the list on Monday');
  assert.match(chat.part('notice').textContent, /Your message wasn’t sent\./);
  assert.equal(chat.part('pending').children.length, 0);
  chat.server.refusal = undefined;
  chat.part('retry').dispatch('click');
  await settle();
  const sends = chat.server.calls('POST', '/messages');
  assert.equal(sends.length, BACKOFF_MS.length + 2);
  assert.equal(new Set(sends.map((send) => send.key)).size, 1, 'every try of one message carries one key');
  assert.equal(chat.part('input').value, '');
  assert.equal(chat.messages().length, 1);
});

test('a send the server took but whose answer was lost goes out again by itself, once, with nothing to fix', async () => {
  const chat = harness();
  await chat.open();
  chat.server.lose = 1;
  await chat.type('yes');
  assert.equal(chat.part('pending').children.length, 1);
  await chat.after(BACKOFF_MS[0]!);
  const [first, second] = chat.server.calls('POST', '/messages');
  assert.equal(first!.key, second!.key);
  assert.equal(chat.messages().length, 1, 'the server took it once');
  assert.equal(chat.part('notice').hidden, true);
  assert.equal(chat.part('input').value, '');
  assert.equal(chat.part('pending').children.length, 0);

  chat.server.finish();
  await chat.poll();
  await chat.type('yes');
  const sends = chat.server.calls('POST', '/messages');
  assert.equal(sends.length, 3);
  assert.notEqual(sends[2]!.key, first!.key, 'the same words sent again on purpose are a new message');
  assert.equal(chat.messages().length, 2);
});

test('a send the server refuses is not retried, and the same text sent later is a new message', async () => {
  const chat = harness();
  await chat.open();
  chat.server.refusal = { status: 500, error: 'internal_error' };
  await chat.type('yes');
  assert.equal(chat.server.calls('POST', '/messages').length, 1);
  assert.match(chat.part('notice').textContent, /Your message wasn’t sent\./);
  assert.equal(chat.part('input').value, 'yes');

  chat.server.refusal = undefined;
  chat.part('input').dispatch('keydown', { key: 'Enter' });
  await settle();
  const [refused, sent] = chat.server.calls('POST', '/messages');
  assert.notEqual(refused!.key, sent!.key);
  assert.equal(chat.messages().length, 1);
  assert.equal(chat.part('notice').hidden, true);
});

test('Try again sends the message that failed, not the draft typed since, under its first key', async () => {
  const chat = harness();
  await chat.open();
  chat.server.refusal = 'network';
  chat.part('input').value = 'Post the list on Monday';
  chat.part('input').dispatch('keydown', { key: 'Enter' });
  chat.part('input').value = 'And copy Dana';
  await settle();
  await chat.giveUp();
  assert.equal(chat.part('input').value, 'And copy Dana', 'the draft typed while the send was out is kept');

  chat.server.refusal = undefined;
  chat.part('retry').dispatch('click');
  await settle();
  const sends = chat.server.calls('POST', '/messages');
  assert.deepEqual([...new Set(sends.map((send) => send.body.text))], ['Post the list on Monday']);
  assert.equal(new Set(sends.map((send) => send.key)).size, 1);
  assert.equal(chat.part('input').value, 'And copy Dana');
  assert.match(chat.messages()[0]!.textContent, /Post the list on Monday/);
});

test('Enter that commits an IME composition does not send', async () => {
  const chat = harness();
  await chat.open();
  chat.part('input').value = 'こんにちは';
  chat.part('input').dispatch('keydown', { key: 'Enter', isComposing: true });
  chat.part('input').dispatch('keydown', { key: 'Enter', keyCode: 229 });
  await settle();
  assert.equal(chat.server.calls('POST', '/messages').length, 0);
  assert.equal(chat.part('input').value, 'こんにちは');
  chat.part('input').dispatch('keydown', { key: 'Enter', keyCode: 13 });
  await settle();
  assert.equal(chat.server.calls('POST', '/messages').length, 1);
});

test('a double click presses once, and the pressed control waits for its answer', async () => {
  const chat = harness();
  const key = chat.server.say(agentMessage({ blocks: BUTTONS }));
  await chat.open();
  const approve = chat.messages()[0]!.control('0.elements.0');
  approve.dispatch('click');
  assert.equal(approve.disabled, true);
  approve.dispatch('click');
  chat.messages()[0]!.control('0.elements.1').dispatch('click');
  assert.equal(chat.document.querySelector('[role="dialog"]'), null, 'no second press on a message whose press is out');
  await settle();
  const presses = chat.server.calls('POST', '/press');
  assert.equal(presses.length, 1);
  assert.equal(chat.part('notice').hidden, true);
  assert.equal(chat.messages()[0]!.control('0.elements.0').disabled, false);

  const repeat = (idempotencyKey: string) => chat.server.fetch(`/admin/api/agents/${PIPELINE.id}/chat/press`, {
    method: 'POST', headers: { 'idempotency-key': idempotencyKey }, body: JSON.stringify(presses[0]!.body),
  });
  assert.equal((await repeat('another-click')).status, 409, 'the routes refuse a second press drawn from the same revision');
  assert.equal((await repeat(presses[0]!.key!)).status, 200, 'and answer a repeat of the first press as they answered it');
  assert.equal(presses[0]!.body.message, key);

  await chat.type('Draft the weekly summary');
  chat.part('stop').dispatch('click');
  assert.equal(chat.part('stop').disabled, true);
  chat.part('stop').dispatch('click');
  await settle();
  assert.equal(chat.server.calls('POST', '/stop').length, 1);
  assert.equal(chat.part('stop').disabled, false);
});

test('a press or New chat whose answer was lost goes out again under its key and is not taken twice', async () => {
  const chat = harness();
  chat.server.say(agentMessage({ blocks: BUTTONS }));
  await chat.open();
  chat.server.lose = 1;
  chat.messages()[0]!.control('0.elements.0').dispatch('click');
  await settle();
  await chat.after(BACKOFF_MS[0]!);
  const presses = chat.server.calls('POST', '/press');
  assert.equal(presses.length, 2);
  assert.equal(presses[0]!.key, presses[1]!.key);
  assert.equal(chat.part('notice').hidden, true, 'the repeat is not mistaken for a press on a changed message');

  const first = chat.server.handle;
  chat.server.lose = 1;
  chat.part('new').dispatch('click');
  chat.find('[role="dialog"]').dispatch('submit');
  assert.equal(chat.part('new').disabled, true);
  await settle();
  await chat.after(BACKOFF_MS[0]!);
  const starts = chat.server.calls('POST', '/new');
  assert.deepEqual(starts.map((start) => start.body.conversation), [first, first]);
  assert.equal(starts[0]!.key, starts[1]!.key);
  assert.equal(chat.reads().at(-1)!.query.conversation, chat.server.handle);
  assert.equal(chat.part('notice').hidden, true, 'no word of another tab');
  assert.equal(chat.messages().length, 0);
});

test('a press nothing answers offers Try again, which sends that press under its first key', async () => {
  const chat = harness();
  chat.server.say(agentMessage({ blocks: BUTTONS }));
  await chat.open();
  chat.server.refusal = 'network';
  chat.messages()[0]!.control('0.elements.0').dispatch('click');
  await settle();
  await chat.giveUp();
  assert.match(chat.part('notice').textContent, /That didn’t go through\./);
  assert.equal(chat.part('retry').hidden, false);
  assert.equal(chat.messages()[0]!.control('0.elements.0').disabled, false);

  chat.server.refusal = undefined;
  chat.part('retry').dispatch('click');
  await settle();
  const presses = chat.server.calls('POST', '/press');
  assert.equal(presses.length, BACKOFF_MS.length + 2);
  assert.equal(new Set(presses.map((press) => press.key)).size, 1);
  assert.equal(chat.part('notice').hidden, true);
});

const REMOVE_IN_MODAL = {
  key: 'opaque-modal-2-5c0e94ab', revision: 4, token: 'submit', title: { type: 'plain_text', text: 'Edit schedule' },
  blocks: [
    { type: 'input', label: { type: 'plain_text', text: 'Time' }, element: { type: 'plain_text_input', token: '0.element' } },
    {
      type: 'actions',
      elements: [{
        type: 'button', text: { type: 'plain_text', text: 'Remove' }, style: 'danger', token: '1.elements.0',
        confirm: {
          title: { type: 'plain_text', text: 'Remove this schedule?' }, text: { type: 'plain_text', text: 'It stops posting.' },
          confirm: { type: 'plain_text', text: 'Remove' }, deny: { type: 'plain_text', text: 'Keep' },
        },
      }],
    },
  ],
  names: [],
};

test('a confirmation asked from inside a modal sits above it, and OK presses the button with the modal as it was', async () => {
  const chat = harness();
  await chat.open();
  chat.server.modal = { ...REMOVE_IN_MODAL };
  await chat.poll();
  const modal = chat.find('[data-wc-dialog="modal"]');
  const field = modal.control('0.element');
  field.value = '9:00 AM';
  const remove = modal.control('1.elements.0');
  remove.focus();
  remove.dispatch('click');

  const confirm = chat.find('[data-wc-dialog="confirm"]');
  assert.match(confirm.textContent, /Remove this schedule\?.*It stops posting\..*Keep.*Remove/);
  assert.equal(chat.find('[data-wc-dialog="modal"]'), modal, 'the modal stays under the confirmation');
  assert.equal(chat.part('modal').inert, true);
  assert.equal(field.value, '9:00 AM');
  assert.equal(chat.server.calls('POST', '/press').length, 0);

  confirm.dispatch('keydown', { key: 'Escape' });
  assert.equal(chat.document.querySelector('[data-wc-dialog="confirm"]'), null);
  assert.equal(chat.find('[data-wc-dialog="modal"]'), modal, 'Escape closes the confirmation only');
  assert.equal(chat.document.activeElement, remove);
  assert.equal(chat.server.calls('POST', '/press').length, 0);

  remove.dispatch('click');
  chat.find('[data-wc-dialog="confirm"]').dispatch('submit');
  await settle();
  assert.deepEqual(chat.server.calls('POST', '/press').map((press) => press.body), [{
    conversation: chat.server.handle, message: REMOVE_IN_MODAL.key, messageRevision: 4, control: '1.elements.0', values: { '0.element': '9:00 AM' },
  }]);
  assert.equal(chat.find('[data-wc-dialog="modal"]'), modal);
  assert.equal(chat.part('modal').inert, false);
  await chat.poll();
  assert.equal(modal.control('0.element').value, '9:00 AM');
});

test('closing a modal tells the server, and a modal that changed shows its new title and button labels', async () => {
  const chat = harness();
  await chat.open();
  chat.server.modal = { ...REMOVE_IN_MODAL, submit: { type: 'plain_text', text: 'Save' } };
  await chat.poll();
  const modal = chat.find('[data-wc-dialog="modal"]');
  modal.control('0.element').value = '9:00 AM';

  chat.server.modal = {
    ...REMOVE_IN_MODAL, revision: 5, title: { type: 'plain_text', text: 'Edit Monday schedule' },
    submit: { type: 'plain_text', text: 'Save changes' }, close: { type: 'plain_text', text: 'Discard' },
  };
  await chat.poll();
  assert.equal(chat.find('[data-wc-dialog="modal"]'), modal, 'the same dialog is repainted');
  assert.equal(chat.part('modal-title').textContent, 'Edit Monday schedule');
  assert.equal(modal.getAttribute('aria-label'), 'Edit Monday schedule');
  assert.equal(chat.find('[data-wc-part="dialog-ok"]').textContent, 'Save changes');
  assert.equal(chat.find('[data-wc="dialog-cancel"]').textContent, 'Discard');
  assert.equal(modal.control('0.element').value, '9:00 AM');

  chat.find('[data-wc="dialog-cancel"]').dispatch('click');
  assert.equal(chat.document.querySelector('[role="dialog"]'), null);
  await settle();
  assert.deepEqual(chat.server.calls('POST', '/press').map((press) => press.body), [{
    conversation: chat.server.handle, message: REMOVE_IN_MODAL.key, messageRevision: 5, dismiss: true,
  }]);
  assert.ok(chat.server.calls('POST', '/press')[0]!.key);
  assert.equal(chat.server.modal, null);
  await chat.poll();
  assert.equal(chat.document.querySelector('[role="dialog"]'), null);
});

test('Tab stays inside the open dialog, and closing it returns focus to the control that opened it', async () => {
  const chat = harness();
  chat.server.say(agentMessage({ markdown: 'Earlier answer.' }));
  await chat.open();
  chat.part('new').focus();
  chat.part('new').dispatch('click');
  const cancel = chat.find('[data-wc="dialog-cancel"]');
  const ok = chat.find('[data-wc-part="dialog-ok"]');
  assert.equal(chat.document.activeElement, cancel);
  assert.equal(chat.part('panel').inert, true);

  assert.equal(cancel.dispatch('keydown', { key: 'Tab' }).defaultPrevented, false, 'Tab moves on inside the dialog as usual');
  ok.focus();
  assert.equal(ok.dispatch('keydown', { key: 'Tab' }).defaultPrevented, true);
  assert.equal(chat.document.activeElement, cancel, 'Tab from the last control wraps to the first');
  assert.equal(cancel.dispatch('keydown', { key: 'Tab', shiftKey: true }).defaultPrevented, true);
  assert.equal(chat.document.activeElement, ok, 'Shift+Tab from the first wraps to the last');

  ok.dispatch('keydown', { key: 'Escape' });
  assert.equal(chat.document.querySelector('[role="dialog"]'), null);
  assert.equal(chat.document.activeElement, chat.part('new'));
  assert.equal(chat.part('panel').inert, false);
});

test('a message the renderer cannot draw leaves the others in place, and later reads go on from there', async () => {
  const chat = harness();
  const render = chat.sandbox.ChickpeaSlackRender as { repaint(node: unknown, value: { markdown?: string }, options: unknown): void };
  const repaint = render.repaint;
  render.repaint = (node, value, options) => {
    if (value.markdown === 'cannot be drawn') throw new Error('cannot draw');
    repaint(node, value, options);
  };
  chat.server.say(agentMessage({ markdown: 'one' }));
  await chat.open();
  const broken = chat.server.say(agentMessage({ markdown: 'cannot be drawn' }));
  chat.server.say(agentMessage({ markdown: 'three' }));
  await chat.poll();
  assert.deepEqual(chat.messages().map((node) => node.textContent.includes('one') || node.textContent.includes('three')), [true, false, true]);
  assert.equal(chat.messages()[1]!.textContent, '');
  assert.equal(chat.part('notice').hidden, true);

  const since = Number(chat.reads().at(-1)!.query.since);
  await chat.poll();
  assert.equal(Number(chat.reads().at(-1)!.query.since) > since, true);
  chat.server.edit(broken, agentMessage({ markdown: 'two' }));
  await chat.poll();
  assert.match(chat.messages()[1]!.textContent, /two/);
  assert.equal(chat.messages().length, 3);
});

test('an Agent the viewer may not chat with costs Admin no second render', async () => {
  const server = new FakeChatApi(PIPELINE.id);
  server.available = false;
  const chat = harness(server);
  chat.admin.render();
  await settle();
  assert.equal(server.calls('GET', '/availability').length, 1);
  assert.equal(chat.admin.renders, 1);
  assert.equal(chat.toggle(), null);
});

test('an availability check that fails leaves an open chat and its button alone', async () => {
  const server = new FakeChatApi(PIPELINE.id);
  const chat = harness(server);
  await chat.open();
  const answer = server.fetch;
  server.fetch = (url, options) => (url.endsWith('/availability') ? Promise.reject(new TypeError('Failed to fetch')) : answer(url, options));
  chat.admin.agent = null;
  chat.admin.render();
  chat.admin.agent = PIPELINE;
  chat.admin.render();
  await settle();
  assert.equal(chat.part('panel').hidden, false);
  assert.ok(chat.toggle());

  server.fetch = answer;
  server.available = false;
  chat.admin.agent = null;
  chat.admin.render();
  chat.admin.agent = PIPELINE;
  chat.admin.render();
  await settle();
  assert.equal(chat.part('panel').hidden, true, 'an answer of false still closes the chat');
  assert.equal(chat.toggle(), null);
});

test('a dialog leaves with the panel when Admin shows another page', async () => {
  const chat = harness();
  chat.server.say(agentMessage({ markdown: 'Earlier answer.' }));
  await chat.open();
  chat.part('new').dispatch('click');
  assert.ok(chat.document.querySelector('[role="dialog"]'));
  chat.admin.agent = null;
  chat.admin.render();
  assert.equal(chat.document.querySelector('[role="dialog"]'), null);
  assert.equal(chat.part('panel').inert, false);
  chat.admin.agent = PIPELINE;
  chat.admin.render();
  await settle();
  assert.equal(chat.server.calls('POST', '/new').length, 0);
  assert.equal(chat.messages().length, 1);
});

test('the panel leaves when Admin shows another Agent and waits while Admin shows another page', async () => {
  const chat = harness();
  await chat.open();
  chat.part('input').value = 'kept while away';
  chat.admin.agent = null;
  chat.admin.render();
  assert.equal(chat.part('panel').hidden, true);
  assert.equal(chat.timers.size, 0);
  chat.admin.agent = PIPELINE;
  chat.admin.render();
  await settle();
  assert.equal(chat.part('panel').hidden, false);
  assert.equal(chat.part('input').value, 'kept while away');

  chat.admin.agent = { id: 'agent_other', name: 'Sprout', avatar: '' };
  chat.admin.render();
  await settle();
  assert.equal(chat.part('panel').hidden, true);
  assert.equal(chat.document.documentElement.getAttribute('data-web-chat'), null);
});

test('nothing internal reaches the panel: no handle, message key, client key, Agent id or revision', async () => {
  const chat = harness();
  const key = chat.server.say(agentMessage({ blocks: BUTTONS }));
  const token = 'c0ffee'.repeat(8);
  chat.server.say(agentMessage({
    text: { type: 'plain_text', text: 'Attached.' },
    files: [{ name: 'report.csv', type: 'text/plain', size: 2048, token }, { name: 'chart.png', type: 'image/png', size: 4096, token: `${token}aa`, image: true }],
  }));
  await chat.open();
  await chat.type('Add a Monday schedule');
  chat.server.status = 'Checking HubSpot…';
  chat.server.modal = {
    key: 'opaque-modal-1-77ab31d0', revision: 9, token: 'submit', title: { type: 'plain_text', text: 'New schedule' },
    blocks: [{ type: 'input', label: { type: 'plain_text', text: 'Time' }, element: { type: 'plain_text_input', token: '0.element' } }], names: [],
  };
  await chat.poll();
  chat.server.refusal = 'network';
  await chat.poll();

  // A file's link is an address in the open Agent's own chat, as the page's own address is. The id shows nowhere else.
  const links = chat.document.body.querySelectorAll('.sk-file-chip,.sk-file-preview');
  const addressed = [...links.map((link) => [link, 'href'] as const), ...links.flatMap((link) => link.querySelectorAll('img')).map((image) => [image, 'src'] as const)];
  assert.equal(addressed.length, 4, 'two chips, one preview and its image');
  for (const [node, attribute] of addressed) {
    assert.match(node.getAttribute(attribute) ?? '', new RegExp(`^/admin/api/agents/${PIPELINE.id}/chat/files/${token}(aa)?$`));
    node.removeAttribute(attribute);
  }
  const html = chat.document.body.outerHTML;
  assert.match(html, /report\.csv.*chart\.png/s);
  assert.match(html, /Checking HubSpot/);
  assert.match(html, /New schedule/);
  for (const secret of [chat.server.handle, key, 'opaque-', 'client-key', PIPELINE.id]) {
    assert.equal(html.includes(secret), false, `${secret} is in the page`);
  }
  assert.doesNotMatch(html, /\b[0-9a-f]{8}-[0-9a-f]{4}-|\b[A-Z][A-Z0-9]{8,}\b|\b[a-z]+_[a-z0-9_]*[0-9a-f]{6,}\b/, 'an id-like value is in the page');
  assert.doesNotMatch(html, /revision|receipt|trace|idempotency|generation|\bconversation\b/i);
});

// Defect caught: the panel drawing a reply's files with no address to load them from, or from another Agent's chat.
test('a reply\'s files are drawn with a download from the open Agent\'s own chat, and show no token', async () => {
  const chat = harness();
  const token = 'c0ffee'.repeat(8);
  chat.server.say(agentMessage({
    text: { type: 'plain_text', text: 'The report and its chart are attached.' },
    files: [{ name: 'report.csv', type: 'text/plain', size: 2048, token }, { name: 'chart.png', type: 'image/png', size: 4096, token: `${token}aa`, image: true }],
  }));
  await chat.open();

  const [message] = chat.messages();
  const address = `/admin/api/agents/${PIPELINE.id}/chat/files/`;
  assert.deepEqual(message!.querySelectorAll('.sk-file-chip').map((chip) => [chip.getAttribute('href'), chip.getAttribute('download'), chip.textContent]), [
    [`${address}${token}`, 'report.csv', 'report.csv2 KBDownload'],
    [`${address}${token}aa`, 'chart.png', 'chart.png4 KBDownload'],
  ]);
  assert.deepEqual(message!.querySelectorAll('img').map((image) => [image.getAttribute('src'), image.getAttribute('alt')]),
    [[`${address}${token}aa`, 'chart.png']], 'the image is previewed from its own link\'s address');
  assert.equal(message!.textContent.includes(token), false, 'no token is shown');
  assert.equal(chat.server.requests.some(({ route }) => route.startsWith('/files')), false, 'the browser loads a file itself, when it is shown or pressed');
});

// Defect caught: every image of a chat read whole as the panel opens, all at once, and again each time its message is redrawn.
test('an image preview loads once it is in view, two at a time, and a redraw keeps the image it loaded', async () => {
  const chat = harness();
  const watched: FakeElement[] = [];
  let seen!: (entries: Array<{ target: FakeElement; isIntersecting: boolean }>) => void;
  chat.sandbox.IntersectionObserver = class {
    constructor(callback: typeof seen) { seen = callback; }
    observe(image: FakeElement) { watched.push(image); }
    unobserve(image: FakeElement) { watched.splice(watched.indexOf(image), 1); }
  };
  const files = ['a1', 'b2', 'c3', 'd4'].map((end) => ({ name: `${end}.png`, type: 'image/png', size: 4096, token: `${'c0ffee'.repeat(8)}${end}`, image: true }));
  const message = { text: { type: 'plain_text', text: 'Four charts.' }, files };
  const key = chat.server.say(agentMessage(message));
  await chat.open();

  const images = () => chat.messages()[0]!.querySelectorAll('img');
  const loaded = () => images().map((image) => image.getAttribute('src')?.slice(-2) ?? null);
  const finish = (image: FakeElement, how: 'onload' | 'onerror' = 'onload') => (image as unknown as Record<string, () => void>)[how]!();
  assert.deepEqual([loaded(), watched.length], [[null, null, null, null], 4], 'nothing loads before it is seen');
  seen(images().map((target) => ({ target, isIntersecting: false })));
  assert.deepEqual(loaded(), [null, null, null, null]);
  seen(images().slice(0, 3).map((target) => ({ target, isIntersecting: true })));
  assert.deepEqual([loaded(), watched.length], [['a1', 'b2', null, null], 1], 'two load together, and the third waits its turn');
  finish(images()[1]!, 'onerror');
  assert.deepEqual(loaded(), ['a1', 'b2', 'c3', null], 'a preview that failed frees its place too');

  const before = images();
  chat.server.edit(key, agentMessage({ ...message, reactions: ['eyes'] }));
  await chat.poll();
  assert.match(chat.messages()[0]!.textContent, /Four charts\./);
  assert.equal(chat.messages()[0]!.querySelectorAll('.sk-reaction').length, 1, 'the message was redrawn');
  assert.deepEqual(images().map((image, index) => image === before[index]), [true, true, true, true], 'with the images it already had');
  assert.deepEqual([loaded(), watched.length], [['a1', 'b2', 'c3', null], 1], 'so nothing is read again, and the unseen one is still only watched');
  finish(images()[0]!);
  finish(images()[2]!);
  seen([{ target: images()[3]!, isIntersecting: true }]);
  assert.deepEqual(loaded(), ['a1', 'b2', 'c3', 'd4']);
});

test('a selected file can be removed or sent on its own, and only the upload token enters the message', async () => {
  const chat = harness();
  await chat.open();
  const file = chat.part('file');
  Object.assign(file, { files: [new File(['one'], 'amount.txt')] });
  file.dispatch('change');
  assert.match(chat.part('selected').textContent, /amount.txt/);
  chat.part('selected').dispatch('click');
  assert.equal(chat.part('selected').hidden, true);
  assert.equal(chat.server.calls('POST', '/upload').length, 0);
  file.dispatch('change');
  await chat.type('');
  await settle();
  assert.deepEqual(chat.server.calls('POST', '/upload')[0]?.body, {
    conversation: chat.server.handle, name: 'amount.txt', chunks: ['b25l'],
  });
  assert.deepEqual(chat.server.calls('POST', '/messages')[0]?.body, {
    conversation: chat.server.handle, text: '', upload: 'sealed-upload',
  });
  assert.equal(chat.part('selected').hidden, true);
});

test('replacing a failed upload drops the retry for the previous file', async () => {
  const chat = harness();
  await chat.open();
  const file = chat.part('file');
  Object.assign(file, { files: [new File(['one'], 'first.txt')] });
  file.dispatch('change');
  chat.server.busyOnce = '/upload';
  await chat.type('Read this.');
  await settle();
  assert.match(chat.part('selected').textContent, /first.txt/);
  Object.assign(file, { files: [new File(['two'], 'second.txt')] });
  file.dispatch('change');
  assert.equal(chat.part('notice').hidden, true);
  await chat.type('Read this.');
  await settle();
  assert.deepEqual(chat.server.calls('POST', '/upload').map(({ body }) => body.name), ['first.txt', 'second.txt']);
});

test('a failed upload never attaches itself to a new draft typed during the send', async () => {
  const chat = harness();
  await chat.open();
  const file = chat.part('file');
  Object.assign(file, { files: [new File(['one'], 'first.txt')] });
  file.dispatch('change');
  const release = chat.server.hold((url) => url.endsWith('/upload'));
  chat.server.busyOnce = '/upload';
  await chat.type('Read this.');
  chat.part('input').value = 'A separate question.';
  release();
  await settle();
  assert.equal(chat.part('selected').hidden, true);
  await chat.type('A separate question.');
  assert.deepEqual(chat.server.calls('POST', '/messages')[0]?.body, {
    conversation: chat.server.handle, text: 'A separate question.',
  });
});
