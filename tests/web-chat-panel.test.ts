import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

import {
  ADMIN_UI_SLACK_RENDER_SCRIPT_PATH,
  ADMIN_UI_WEB_CHAT_SCRIPT_PATH,
  ADMIN_UI_WEB_CHAT_STYLESHEET_PATH,
} from '../src/admin/ui-assets.ts';
import { renderAdminPage } from '../src/admin/page.ts';
import { agentMessage, FakeChatApi, type FakeResponse } from './helpers/web-chat-api.ts';
import { FakeDocument, type FakeElement } from './helpers/web-chat-dom.ts';

const PIPELINE = { id: 'agent_pipeline', name: 'Pipeline', avatar: '' };
const PRIVACY = 'Only you can see this chat in Admin. It isn’t posted to Slack.';

function asset(path: string): string {
  return readFileSync(new URL(`../assets/${path}`, import.meta.url), 'utf8');
}

interface Panel {
  buttonHtml(agentId: string): string;
  show(agent: typeof PIPELINE | null): void;
}

async function settle(): Promise<void> {
  for (let turn = 0; turn < 6; turn += 1) await new Promise<void>((resolve) => { setImmediate(resolve); });
}

/**
 * The panel's script beside the renderer, over a fake DOM and the fake chat
 * routes. `admin.render()` does what Admin's render() does to the page: it
 * replaces everything inside #app and tells the panel which Agent is showing.
 */
function harness(server = new FakeChatApi(PIPELINE.id)) {
  const document = new FakeDocument();
  const app = document.createElement('div');
  document.body.appendChild(app);
  const timers = new Map<number, { run: () => void; ms: number }>();
  const windowListeners: Record<string, () => void> = {};
  const changedAgents: string[] = [];
  let nextTimer = 1;
  let nextClientKey = 1;
  const sandbox = vm.createContext({
    document,
    URL,
    crypto: { randomUUID: () => `client-key-${nextClientKey++}-5d2e8b10` },
    setTimeout(run: () => void, ms: number) {
      timers.set(nextTimer, { run, ms });
      return nextTimer++;
    },
    clearTimeout(id: number) { timers.delete(id); },
    addEventListener(type: string, listener: () => void) { windowListeners[type] = listener; },
  });
  vm.runInContext(asset(ADMIN_UI_SLACK_RENDER_SCRIPT_PATH), sandbox);
  vm.runInContext(asset(ADMIN_UI_WEB_CHAT_SCRIPT_PATH), sandbox);

  const admin = {
    agent: PIPELINE as typeof PIPELINE | null,
    renders: 0,
    render() {
      admin.renders += 1;
      app.innerHTML = `<main>${admin.agent ? panel.buttonHtml(admin.agent.id) : ''}</main>`;
      panel.show(admin.agent);
    },
  };
  // Admin's api(): the parsed body, or an error carrying the route's error code and payload.
  async function api(path: string, options?: Parameters<FakeChatApi['fetch']>[1]): Promise<unknown> {
    const response: FakeResponse = await server.fetch(path, options);
    const body = JSON.parse(await response.text()) as { error?: string };
    if (response.ok) return body;
    throw Object.assign(new Error(body.error ?? `HTTP ${response.status}`), { status: response.status, payload: body });
  }
  const panel = (sandbox.ChickpeaWebChat as { attach(host: unknown): Panel }).attach({
    api,
    render: () => admin.render(),
    agentChanged: (agentId: string) => { changedAgents.push(agentId); },
  });

  const find = (selector: string): FakeElement => {
    const found = document.querySelector(selector);
    assert.ok(found, `no ${selector} in the page`);
    return found;
  };
  const part = (name: string) => find(`[data-wc-part="${name}"]`);
  return {
    document, app, server, admin, timers, changedAgents, find, part,
    toggle: () => document.querySelector('[data-web-chat-toggle]'),
    /** Shows the Agent page, waits for the availability answer, and opens the panel. */
    async open() {
      admin.render();
      await settle();
      find('[data-web-chat-toggle]').dispatch('click');
      await settle();
    },
    async type(text: string, key = 'Enter', shiftKey = false) {
      part('input').value = text;
      part('input').dispatch('input');
      part('input').dispatch('keydown', { key, shiftKey });
      await settle();
    },
    /** Runs the one poll the panel has scheduled, and returns the delay it asked for. */
    async poll() {
      assert.equal(timers.size, 1, 'the panel keeps exactly one poll scheduled');
      const [[id, timer]] = [...timers] as [[number, { run: () => void; ms: number }]];
      timers.delete(id);
      timer.run();
      await settle();
      return timer.ms;
    },
    async focusWindow() {
      windowListeners.focus!();
      await settle();
    },
    async setHidden(hidden: boolean) {
      document.hidden = hidden;
      document.listeners.get('visibilitychange')!.forEach((listener) => listener({} as never));
      await settle();
    },
    messages: () => part('list').children,
    panelText: () => part('panel').textContent,
    reads: () => server.calls('GET', ''),
  };
}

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
  assert.deepEqual(scripts, ['admin-ui/slack-render.js', 'admin-ui/web-chat.js', 'admin-ui/admin.js']);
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
  chat.server.modal = null;
  dialog.dispatch('submit');
  await settle();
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
  assert.equal(body.scrollTop, 2000, 'a reader near the bottom follows new messages');
  assert.deepEqual(chat.messages().map((node) => node === second), [true, false], 'the deleted message is gone');
});

test('scrolling to the top loads the older page above what is shown', async () => {
  const chat = harness();
  chat.server.pageSize = 2;
  for (const text of ['one', 'two', 'three', 'four', 'five']) chat.server.say(agentMessage({ markdown: text }));
  await chat.open();
  const texts = () => chat.messages().map((node) => node.querySelectorAll('.sk-markdown')[0]!.textContent);
  assert.deepEqual(texts(), ['four', 'five']);

  chat.part('body').dispatch('scroll');
  await settle();
  assert.deepEqual(texts(), ['two', 'three', 'four', 'five']);
  assert.equal(chat.reads().at(-1)!.query.before, '3');
  chat.part('body').dispatch('scroll');
  await settle();
  assert.deepEqual(texts(), ['one', 'two', 'three', 'four', 'five']);
  chat.part('body').dispatch('scroll');
  await settle();
  assert.equal(chat.reads().filter((read) => read.query.before !== undefined).length, 2, 'no page is left to ask for');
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

test('a failed read offers a retry, and a failed send returns the draft and goes out again under the same key', async () => {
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
  assert.equal(chat.part('input').value, 'Post the list on Monday');
  assert.match(chat.part('notice').textContent, /Your message wasn’t sent\./);
  assert.equal(chat.part('pending').children.length, 0);
  chat.server.refusal = undefined;
  chat.part('retry').dispatch('click');
  await settle();
  const sends = chat.server.calls('POST', '/messages');
  assert.equal(sends.length, 2);
  assert.equal(sends[0]!.key, sends[1]!.key);
  assert.equal(chat.part('input').value, '');
  assert.equal(chat.messages().length, 1);
});

test('Try again sends the message that failed, not the draft typed since, under its first key', async () => {
  const chat = harness();
  await chat.open();
  chat.server.refusal = 'network';
  chat.part('input').value = 'Post the list on Monday';
  chat.part('input').dispatch('keydown', { key: 'Enter' });
  chat.part('input').value = 'And copy Dana';
  await settle();
  assert.equal(chat.part('input').value, 'And copy Dana', 'the draft typed while the send was out is kept');

  chat.server.refusal = undefined;
  chat.part('retry').dispatch('click');
  await settle();
  const sends = chat.server.calls('POST', '/messages');
  assert.deepEqual(sends.map((send) => send.body.text), ['Post the list on Monday', 'Post the list on Monday']);
  assert.equal(sends[0]!.key, sends[1]!.key);
  assert.equal(chat.part('input').value, 'And copy Dana');
  assert.match(chat.messages()[0]!.textContent, /Post the list on Monday/);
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

  const html = chat.document.body.outerHTML;
  assert.match(html, /Checking HubSpot/);
  assert.match(html, /New schedule/);
  for (const secret of [chat.server.handle, key, 'opaque-', 'client-key', PIPELINE.id]) {
    assert.equal(html.includes(secret), false, `${secret} is in the page`);
  }
  assert.doesNotMatch(html, /\b[0-9a-f]{8}-[0-9a-f]{4}-|\b[A-Z][A-Z0-9]{8,}\b|\b[a-z]+_[a-z0-9_]*[0-9a-f]{6,}\b/, 'an id-like value is in the page');
  assert.doesNotMatch(html, /revision|receipt|trace|idempotency|generation|\bconversation\b/i);
});
