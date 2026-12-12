/**
 * The chat panel when two things overlap: a second input while a press is out,
 * a modal the viewer closed and the server still reports, an answer that
 * crosses New chat, a send whose answer never came back, and a preview still
 * loading or waiting when its chat is closed or replaced.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import vm from 'node:vm';

import { agentMessage } from './helpers/web-chat-api.ts';
import type { FakeElement } from './helpers/web-chat-dom.ts';
import { BACKOFF_MS, harness, NOTICE_MS, PIPELINE, settle } from './helpers/web-chat-panel.ts';

const day = (text: string) => ({ text: { type: 'plain_text', text } });

const CONTROLS = [{
  type: 'actions',
  elements: [
    { type: 'button', text: { type: 'plain_text', text: 'Approve' }, token: '0.elements.0' },
    { type: 'static_select', token: '0.elements.1', placeholder: { type: 'plain_text', text: 'Pick a day' }, options: [day('Monday'), day('Friday')] },
    { type: 'static_select', token: '0.elements.2', placeholder: { type: 'plain_text', text: 'Pick a time' }, options: [day('9:00 AM'), day('2:00 PM')] },
  ],
}];

const MODAL = {
  key: 'opaque-modal-3-18fd02c6', revision: 4, token: 'submit', title: { type: 'plain_text', text: 'Edit schedule' },
  blocks: [{ type: 'input', label: { type: 'plain_text', text: 'Time' }, element: { type: 'plain_text_input', token: '0.element' } }],
  names: [],
};

const posts = (route: string) => (url: string, method: string) => method === 'POST' && url.endsWith(route);
const modalOf = (chat: ReturnType<typeof harness>) => chat.document.querySelector('[data-wc-dialog="modal"]');

async function startNewChat(chat: ReturnType<typeof harness>): Promise<void> {
  chat.part('new').dispatch('click');
  chat.find('[data-wc-dialog="confirm"]').dispatch('submit');
  await settle();
}

test('while a press is out the rest of its message, or of its modal, takes no input', async () => {
  const chat = harness();
  chat.server.say(agentMessage({ blocks: CONTROLS }));
  await chat.open();
  const [message] = chat.messages();
  let release = chat.server.hold(posts('/press'));
  const select = message!.control('0.elements.1');
  select.options[1]!.selected = true;
  select.dispatch('change');
  await settle();
  assert.equal(message!.inert, true, 'a second control cannot be changed while the first waits');
  release();
  await settle();
  assert.equal(chat.server.calls('POST', '/press').length, 1);
  assert.equal(chat.messages()[0]!.inert, false);

  chat.server.modal = { ...MODAL };
  await chat.poll();
  release = chat.server.hold(posts('/press'));
  modalOf(chat)!.dispatch('submit');
  await settle();
  assert.equal(chat.part('modal-body').inert, true);
  chat.server.pressAnswer = () => ({ errors: { '0.element': 'Use a time like 9:00 AM.' } });
  release();
  await settle();
  assert.equal(chat.part('modal-body').inert, false, 'the fields take input again to fix the error');
});

test('a modal whose dismiss is refused comes back with the notice, and closes when the dismiss goes through', async () => {
  const chat = harness();
  await chat.open();
  chat.server.modal = { ...MODAL };
  await chat.poll();
  chat.server.refusal = { status: 500, error: 'internal_error' };
  chat.find('[data-wc="dialog-cancel"]').dispatch('click');
  assert.equal(modalOf(chat) === null, true);
  await settle();
  assert.ok(modalOf(chat), 'the server still holds the modal, so the viewer has it again');
  assert.match(chat.part('notice').textContent, /That didn’t go through\./);
  assert.equal(chat.part('notice').hidden, false);

  chat.server.refusal = undefined;
  chat.find('[data-wc="dialog-cancel"]').dispatch('click');
  await settle();
  assert.equal(chat.server.modal, null);
  assert.equal(modalOf(chat) === null, true);
});

test('a closed modal stays shut while a read still reports it, and shows when the server reports it again later', async () => {
  const chat = harness();
  await chat.open();
  chat.server.modal = { ...MODAL };
  await chat.poll();
  const release = chat.server.hold(posts('/press'));
  chat.find('[data-wc="dialog-cancel"]').dispatch('click');
  await chat.poll();
  assert.ok(chat.server.modal, 'the dismiss has not reached the server');
  assert.equal(modalOf(chat) === null, true, 'a read from before the dismiss landed does not reopen it');
  release();
  await settle();
  assert.equal(chat.server.modal, null);
  assert.equal(modalOf(chat) === null, true);

  chat.server.modal = { ...MODAL };
  await chat.poll();
  assert.ok(modalOf(chat), 'the memory of the close ended with the read that reported no modal');
});

test('a retry made for a conversation New chat replaced is not posted', async () => {
  const chat = harness();
  chat.server.say(agentMessage({ blocks: CONTROLS }));
  await chat.open();
  chat.server.lose = 1;
  chat.messages()[0]!.control('0.elements.0').dispatch('click');
  await settle();
  await startNewChat(chat);
  assert.equal(chat.messages().length, 0);

  await chat.after(BACKOFF_MS[0]!);
  assert.equal(chat.server.calls('POST', '/press').length, 1, 'the press belonged to the chat that was cleared');
  assert.equal(chat.part('notice').hidden, true);
});

test('an answer that names the conversation the panel already holds is not another tab’s New chat', async () => {
  const chat = harness();
  chat.server.say(agentMessage({ blocks: CONTROLS }));
  await chat.open();
  const release = chat.server.hold(posts('/press'));
  chat.messages()[0]!.control('0.elements.0').dispatch('click');
  await startNewChat(chat);
  await chat.type('Start over with Fridays');
  const reads = chat.reads().length;

  release();
  await settle();
  assert.equal(chat.server.calls('POST', '/press')[0]!.body.conversation === chat.server.handle, false);
  assert.equal(chat.part('notice').hidden, true, 'no word of another tab');
  assert.equal(chat.reads().length, reads, 'the panel does not start over a second time');
  assert.equal(chat.messages().length, 1);
});

test('Send waits while New chat is out, so a message is not taken by the chat being cleared', async () => {
  const chat = harness();
  chat.server.say(agentMessage({ markdown: 'Earlier answer.' }));
  await chat.open();
  chat.server.lose = 1;
  await startNewChat(chat);
  assert.equal(chat.part('send').disabled, true);
  await chat.type('First message of the new chat');
  assert.equal(chat.server.calls('POST', '/messages').length, 0);
  assert.equal(chat.part('input').value, 'First message of the new chat', 'the draft waits');

  await chat.after(BACKOFF_MS[0]!);
  assert.equal(chat.part('send').disabled, false);
  chat.part('input').dispatch('keydown', { key: 'Enter' });
  await settle();
  assert.deepEqual(chat.server.calls('POST', '/messages').map((send) => send.body.conversation), [chat.server.handle]);
  assert.equal(chat.messages().length, 1);
});

test('a dialog keeps the focus and still hears Escape and Tab when the control that had the focus stops taking input', async () => {
  const chat = harness();
  await chat.open();
  chat.server.modal = { ...MODAL };
  await chat.poll();
  const ok = chat.find('[data-wc-part="dialog-ok"]');
  const cancel = chat.find('[data-wc="dialog-cancel"]');
  ok.focus();
  const release = chat.server.hold(posts('/press'));
  modalOf(chat)!.dispatch('submit');
  assert.equal(ok.disabled, true);
  assert.equal(chat.document.activeElement, cancel, 'the focus moves to a control that still takes it');

  chat.document.activeElement = null;
  assert.equal(chat.document.body.dispatch('keydown', { key: 'Tab' }).defaultPrevented, true);
  assert.equal(chat.document.activeElement, cancel, 'Tab from outside comes back in, past the fields that are held');

  chat.server.pressAnswer = () => ({ errors: {} });
  release();
  await settle();
  assert.equal(chat.document.activeElement, ok, 'the focus returns to Submit with its answer');
  chat.document.activeElement = null;
  chat.document.body.dispatch('keydown', { key: 'Escape' });
  assert.equal(modalOf(chat) === null, true, 'Escape is heard with the focus outside the dialog');
});

test('a modal that arrived under a confirmation opens when the confirmation closes', async () => {
  const chat = harness();
  chat.server.say(agentMessage({ markdown: 'Earlier answer.' }));
  await chat.open();
  chat.part('new').dispatch('click');
  chat.server.modal = { ...MODAL };
  await chat.poll();
  assert.equal(modalOf(chat) === null, true, 'the confirmation is answered first');

  chat.find('[data-wc="dialog-cancel"]').dispatch('click');
  assert.equal(chat.document.querySelector('[data-wc-dialog="confirm"]') === null, true);
  assert.match(modalOf(chat)!.textContent, /Edit schedule/);
});

async function staleNotice(): Promise<ReturnType<typeof harness>> {
  const chat = harness();
  const key = chat.server.say(agentMessage({ blocks: CONTROLS }));
  await chat.open();
  chat.server.edit(key, agentMessage({ markdown: 'Approved by Dana.' }));
  chat.messages()[0]!.control('0.elements.0').dispatch('click');
  await settle();
  assert.match(chat.part('notice').textContent, /That changed/);
  return chat;
}

test('a notice with no retry stays through any number of reads and leaves after five seconds or with the next action', async () => {
  const timed = await staleNotice();
  await timed.poll();
  await timed.poll();
  await timed.focusWindow();
  assert.equal(timed.part('notice').hidden, false, 'reads do not use it up');
  await timed.after(NOTICE_MS);
  assert.equal(timed.part('notice').hidden, true);

  const acted = await staleNotice();
  await acted.type('Thanks');
  assert.equal(acted.part('notice').hidden, true);
});

test('a modal the renderer cannot draw stays shut and the read goes on', async () => {
  const chat = harness();
  const render = chat.sandbox.ChickpeaSlackRender as { repaint(node: unknown, value: { blocks?: unknown }, options: unknown): void };
  const repaint = render.repaint;
  render.repaint = (node, value, options) => {
    if (JSON.stringify(value.blocks ?? '').includes('Cannot be drawn')) throw new Error('cannot draw');
    repaint(node, value, options);
  };
  await chat.open();
  chat.server.modal = { ...MODAL, blocks: [{ type: 'section', text: { type: 'plain_text', text: 'Cannot be drawn' } }] };
  chat.server.say(agentMessage({ markdown: 'Said with the modal.' }));
  chat.server.changeAgent();
  await chat.poll();
  assert.equal(chat.document.querySelector('[role="dialog"]') === null, true);
  assert.equal(chat.part('notice').hidden, true, 'the read is not reported as unreachable');
  assert.equal(chat.messages().length, 1);
  assert.equal(chat.changedAgents.length, 1, 'the rest of the read is applied');
  const writes = chat.part('modal').writes;
  await chat.poll();
  assert.equal(chat.part('modal').writes, writes, 'it is not opened and closed again with each read');

  chat.server.modal = { ...MODAL, revision: 5 };
  await chat.poll();
  assert.ok(modalOf(chat), 'the next revision is drawn');
});

const reads = (url: string, method: string) => method === 'GET' && !url.endsWith('/availability');

test('a message that shows up under its send’s key clears the notice that it wasn’t sent and the draft handed back', async () => {
  const chat = harness();
  await chat.open();
  chat.server.lose = BACKOFF_MS.length + 1;
  await chat.type('Post the list on Monday');
  const release = chat.server.hold(reads);
  await chat.giveUp();
  assert.match(chat.part('notice').textContent, /Your message wasn’t sent\./);
  assert.equal(chat.part('input').value, 'Post the list on Monday');

  release();
  await settle();
  assert.equal(chat.messages().length, 1, 'the server took it the first time, and giving up rereads at once');
  assert.equal(chat.part('notice').hidden, true);
  assert.equal(chat.part('input').value, '', 'nothing is left to send twice');

  const edited = harness();
  await edited.open();
  edited.server.lose = BACKOFF_MS.length + 1;
  await edited.type('Post the list on Monday');
  const held = edited.server.hold(reads);
  await edited.giveUp();
  edited.part('input').value = 'Post the list on Monday, please';
  held();
  await settle();
  assert.equal(edited.part('notice').hidden, true);
  assert.equal(edited.part('input').value, 'Post the list on Monday, please', 'a draft the viewer changed is theirs');
});

test('a message that shows up while its send is still being retried replaces the pending bubble', async () => {
  const chat = harness();
  await chat.open();
  chat.server.lose = 1;
  await chat.type('Post the list on Monday');
  assert.equal(chat.part('pending').children.length, 1);
  await chat.focusWindow();
  assert.equal(chat.part('pending').children.length, 0);
  assert.equal(chat.messages().length, 1);

  await chat.after(BACKOFF_MS[0]!);
  const sends = chat.server.calls('POST', '/messages');
  assert.equal(sends.length, 2);
  assert.equal(sends[0]!.key, sends[1]!.key);
  assert.equal(chat.messages().length, 1);
  assert.equal(chat.part('notice').hidden, true);
});

test('a retry waiting when the panel closes is not posted, also once the panel is open again', async () => {
  const chat = harness();
  chat.server.say(agentMessage({ blocks: CONTROLS }));
  await chat.open();
  chat.server.lose = 1;
  chat.messages()[0]!.control('0.elements.0').dispatch('click');
  await settle();
  chat.find('[data-web-chat-toggle]').dispatch('click');
  assert.equal(chat.part('panel').hidden, true);
  chat.find('[data-web-chat-toggle]').dispatch('click');
  await settle();

  await chat.after(BACKOFF_MS[0]!);
  assert.equal(chat.server.calls('POST', '/press').length, 1);
});

test('one older page is asked for at a time', async () => {
  const chat = harness();
  chat.server.pageSize = 2;
  for (const text of ['one', 'two', 'three', 'four', 'five']) chat.server.say(agentMessage({ markdown: text }));
  const body = await chat.openSized(600, 400);
  let asked = 0;
  const release = chat.server.hold((url) => url.includes('before=') && (asked += 1) > 0);
  body.scrollTop = 0;
  body.dispatch('scroll');
  body.dispatch('scroll');
  await settle();
  assert.equal(asked, 1);

  release();
  await settle();
  assert.equal(chat.messages().length, 4);
  assert.deepEqual(chat.reads().filter((read) => read.query.before !== undefined).map((read) => read.query.before), ['3']);
});

test('a dismiss the server took is not undone when every answer to it is lost', async () => {
  const chat = harness();
  await chat.open();
  chat.server.modal = { ...MODAL };
  await chat.poll();
  chat.server.lose = BACKOFF_MS.length + 1;
  chat.find('[data-wc="dialog-cancel"]').dispatch('click');
  await settle();
  await chat.giveUp();
  assert.equal(chat.server.modal, null);
  assert.equal(modalOf(chat) === null, true, 'the read after the lost answers shows no modal');
});

test('New chat leaves the focus in the composer', async () => {
  const chat = harness();
  chat.server.say(agentMessage({ markdown: 'Done.' }));
  await chat.open();
  await startNewChat(chat);
  assert.equal(chat.document.activeElement, chat.part('input'));
});

test('an Agent page reached with ?chat=open opens its chat once the viewer may chat, and drops the parameter', async () => {
  const chat = harness(undefined, '?tab=runs&chat=open');
  chat.admin.render();
  await settle();
  assert.equal(chat.part('panel').hidden, false);
  assert.deepEqual(chat.addresses, [`/admin/agents/${chat.admin.agent!.id}?tab=runs`]);

  const refused = harness(undefined, '?chat=open');
  refused.server.available = false;
  refused.admin.render();
  await settle();
  assert.equal(refused.document.querySelector('[data-wc-part="panel"]')?.hidden ?? true, true);
  assert.deepEqual(refused.addresses, []);
});

test('a message a read reports for the first time goes where its time puts it, or waits for its older page', async () => {
  const chat = harness();
  chat.server.pageSize = 2;
  const minute = (n: number) => Date.UTC(2026, 11, 10, 22, n);
  const keys = ['one', 'two', 'three', 'four'].map((text, n) => chat.server.say(agentMessage({ markdown: text, at: minute(n * 2) })));
  await chat.openSized(600, 400);
  const shown = () => chat.messages().map((message) => message.textContent.replace(/^.*? [AP]M/, '').trim());
  assert.deepEqual(shown(), ['three', 'four']);

  chat.server.edit(keys[0]!, agentMessage({ markdown: 'one, redrawn', at: minute(0) }));
  await chat.poll();
  assert.deepEqual(shown(), ['three', 'four'], 'a message above the loaded pages waits for its page');

  chat.server.say(agentMessage({ markdown: 'three and a half', at: minute(5) }));
  await chat.poll();
  assert.deepEqual(shown(), ['three', 'three and a half', 'four']);

  chat.part('body').scrollTop = 0;
  chat.part('body').dispatch('scroll');
  await settle();
  assert.deepEqual(shown(), ['one, redrawn', 'two', 'three', 'three and a half', 'four'], 'its page draws it once, in order');
});

test('an older page answered before a redraw or a deletion does not undo it', async () => {
  const chat = harness();
  chat.server.pageSize = 2;
  const minute = (n: number) => Date.UTC(2026, 11, 10, 22, n);
  const keys = ['one', 'two', 'three', 'four'].map((text, n) => chat.server.say(agentMessage({ markdown: text, at: minute(n * 2) })));
  await chat.openSized(600, 400);
  const shown = () => chat.messages().map((message) => message.textContent.replace(/^.*? [AP]M/, '').trim());

  const answer = chat.server.fetch.bind(chat.server);
  let deliver: () => void = () => {};
  chat.server.fetch = (url, options) => {
    if (!url.includes('before=')) return answer(url, options);
    const stale = answer(url, options);
    return new Promise((resolve) => { deliver = () => resolve(stale); });
  };
  chat.part('body').scrollTop = 0;
  chat.part('body').dispatch('scroll');
  await settle();
  chat.server.edit(keys[1]!, agentMessage({ markdown: 'two, redrawn', at: minute(2) }));
  chat.server.remove(keys[0]!);
  await chat.poll();
  deliver();
  await settle();
  assert.deepEqual(shown(), ['two, redrawn', 'three', 'four']);
});

test('a redrawn message sharing its millisecond with the oldest loaded one waits for its page', async () => {
  const chat = harness();
  chat.server.pageSize = 2;
  const same = Date.UTC(2026, 11, 10, 22, 4);
  const keys = [['one', same - 60_000], ['two', same], ['three', same], ['four', same + 60_000]]
    .map(([text, at]) => chat.server.say(agentMessage({ markdown: text, at })));
  await chat.openSized(600, 400);
  const shown = () => chat.messages().map((message) => message.textContent.replace(/^.*? [AP]M/, '').trim());
  assert.deepEqual(shown(), ['three', 'four']);

  chat.server.edit(keys[1]!, agentMessage({ markdown: 'two, redrawn', at: same }));
  await chat.poll();
  assert.deepEqual(shown(), ['three', 'four']);
  chat.part('body').scrollTop = 0;
  chat.part('body').dispatch('scroll');
  await settle();
  assert.deepEqual(shown(), ['one', 'two, redrawn', 'three', 'four']);
});

test('a read that says too much changed replaces what the panel holds with the latest page', async () => {
  const chat = harness();
  chat.server.pageSize = 2;
  chat.server.deltaLimit = 1;
  const minute = (n: number) => Date.UTC(2026, 11, 10, 22, n);
  const keys = ['one', 'two', 'three'].map((text, n) => chat.server.say(agentMessage({ markdown: text, at: minute(n) })));
  await chat.openSized(600, 400);
  const shown = () => chat.messages().map((message) => message.textContent.replace(/^.*? [AP]M/, '').trim());
  assert.deepEqual(shown(), ['two', 'three']);

  chat.server.edit(keys[0]!, agentMessage({ markdown: 'one, redrawn', at: minute(0) }));
  chat.server.edit(keys[2]!, agentMessage({ markdown: 'three, redrawn', at: minute(2) }));
  chat.server.say(agentMessage({ markdown: 'four', at: minute(3) }));
  await chat.poll();
  assert.deepEqual(shown(), ['three, redrawn', 'four']);

  chat.part('body').scrollTop = 0;
  chat.part('body').dispatch('scroll');
  await settle();
  assert.deepEqual(shown(), ['one, redrawn', 'two', 'three, redrawn', 'four']);
});

test('a press the routes are still answering for the same key rereads instead of failing', async () => {
  const chat = harness();
  chat.server.say(agentMessage({ blocks: CONTROLS }));
  await chat.open();
  chat.server.busyOnce = '/press';
  const reads = chat.reads().length;
  chat.messages()[0]!.control('0.elements.0').dispatch('click');
  await settle();
  assert.equal(chat.part('notice').hidden, true);
  assert.ok(chat.reads().length > reads, 'it reads the latest');
});

test('an Agent the viewer could not chat with is asked about again on a later render, not on every one', async () => {
  const chat = harness();
  chat.server.available = false;
  chat.admin.render();
  await settle();
  assert.equal(chat.toggle(), null);
  chat.server.available = true;
  chat.admin.render();
  await settle();
  assert.equal(chat.toggle(), null, 'a render right after the answer does not ask again');
  assert.equal(chat.server.calls('GET', '/availability').length, 1);

  vm.runInContext('Date.now = ((now) => () => now() + 15000)(Date.now)', chat.sandbox);
  chat.admin.render();
  await settle();
  assert.ok(chat.toggle(), 'the button comes back once the Agent may be chatted with');
  assert.equal(chat.server.calls('GET', '/availability').length, 2);
});

test('the Chat button follows the Agent\'s saved record: archived it goes, restored it comes back, without waiting', async () => {
  const chat = harness();
  chat.admin.render();
  await settle();
  assert.ok(chat.toggle());

  chat.server.available = false;
  chat.admin.agent = { ...chat.admin.agent!, saved: '{"lifecycle":"archived"}' } as typeof chat.admin.agent;
  chat.admin.render();
  await settle();
  assert.equal(chat.toggle(), null, 'archived');

  chat.server.available = true;
  chat.admin.agent = { ...chat.admin.agent!, saved: '{"lifecycle":"active"}' } as typeof chat.admin.agent;
  chat.admin.render();
  await settle();
  assert.ok(chat.toggle(), 'restored, before any idle poll');
  assert.equal(chat.server.calls('GET', '/availability').length, 3);
});

test('an earlier availability answer that arrives late does not undo a later one', async () => {
  const chat = harness();
  chat.admin.render();
  await settle();
  assert.ok(chat.toggle());
  const held = chat.server.hold((url) => url.endsWith('/availability'));
  chat.server.available = false;
  chat.admin.agent = { ...chat.admin.agent!, saved: 'archiving' } as typeof chat.admin.agent;
  chat.admin.render();
  chat.admin.agent = { ...chat.admin.agent!, saved: 'archived' } as typeof chat.admin.agent;
  chat.admin.render();
  held();
  await settle();
  assert.equal(chat.toggle(), null);
});

// Defect caught: a closed or replaced chat still reading files: a queued preview started by a load that finished after
// Close, or an unseen one left watched and started by the next panel's scroll.
test('closing the panel, New chat, another Agent, a redraw and a deletion give up the previews they discard', async () => {
  const chat = harness();
  const watched: FakeElement[] = [];
  let seen!: (entries: Array<{ target: FakeElement; isIntersecting: boolean }>) => void;
  chat.sandbox.IntersectionObserver = class {
    constructor(callback: typeof seen) { seen = callback; }
    observe(image: FakeElement) { watched.push(image); }
    unobserve(image: FakeElement) { if (watched.includes(image)) watched.splice(watched.indexOf(image), 1); }
  };
  const charts = (ends: string[]) => ({
    text: { type: 'plain_text', text: 'Charts.' },
    files: ends.map((end) => ({ name: `${end}.png`, type: 'image/png', size: 4096, token: `${'c0ffee'.repeat(8)}${end}`, image: true })),
  });
  const images = () => chat.messages().flatMap((message) => message.querySelectorAll('img'));
  const loading = (all: FakeElement[]) => all.map((image) => image.getAttribute('src')?.slice(-2) ?? null);
  const handler = (image: FakeElement) => (image as unknown as { onload: (() => void) | null }).onload;
  // As a browser's observer does, this one reports only the targets it still watches.
  const inView = (all: FakeElement[]) => seen(all.filter((target) => watched.includes(target)).map((target) => ({ target, isIntersecting: true })));

  const key = chat.server.say(agentMessage(charts(['a1', 'b2', 'c3', 'd4'])));
  const other = chat.server.say(agentMessage(charts(['e5'])));
  await chat.open();
  const first = images();
  inView(first.slice(0, 3));
  assert.deepEqual([loading(first), watched.length], [['a1', 'b2', null, null, null], 2]);

  chat.server.edit(key, agentMessage(charts(['a1', 'd4'])));
  chat.server.remove(other);
  await chat.poll();
  assert.deepEqual([loading(first), watched.map((image) => first.indexOf(image))], [['a1', null, null, null, null], [3]],
    'the redraw stopped the load it dropped and gave its place to none it dropped, and the deleted message\'s preview is not watched');

  const done = handler(first[0]!)!;
  chat.find('[data-wc="close"]').dispatch('click');
  done.call(first[0]);
  inView(first);
  assert.deepEqual([loading(first), watched.length, images().length], [[null, null, null, null, null], 0, 0], 'no preview starts after Close');

  await chat.open();
  const reopened = images();
  assert.deepEqual([watched.map((image) => reopened.indexOf(image)), reopened.some((image) => first.includes(image))], [[0, 1], false],
    'a reopened panel watches only its own previews');
  inView(reopened);
  assert.deepEqual(loading(reopened), ['a1', 'd4']);

  chat.part('new').dispatch('click');
  chat.find('[role="dialog"]').dispatch('submit');
  await settle();
  assert.deepEqual([loading(reopened), watched.length], [[null, null], 0], 'New chat gives up the loads of the chat it replaced');

  chat.server.say(agentMessage(charts(['f6'])));
  await chat.poll();
  const last = images();
  assert.equal(watched.length, 1);
  chat.admin.agent = { id: 'agent_other', name: 'Other', avatar: '' };
  chat.admin.render();
  inView(last);
  assert.deepEqual([loading(last), watched.length], [[null], 0], 'and so does showing another Agent');
});

// Defect caught: leaving the Agent's page hid the panel but left its previews loading and queued.
test('leaving the Agent page stops the panel\'s previews, and coming back loads the ones not yet loaded', async () => {
  const chat = harness();
  const watched: FakeElement[] = [];
  let seen!: (entries: Array<{ target: FakeElement; isIntersecting: boolean }>) => void;
  chat.sandbox.IntersectionObserver = class {
    constructor(callback: typeof seen) { seen = callback; }
    observe(image: FakeElement) { if (!watched.includes(image)) watched.push(image); }
    unobserve(image: FakeElement) { if (watched.includes(image)) watched.splice(watched.indexOf(image), 1); }
  };
  const files = ['a1', 'b2', 'c3'].map((end) => ({ name: `${end}.png`, type: 'image/png', size: 4096, token: `${'c0ffee'.repeat(8)}${end}`, image: true }));
  chat.server.say(agentMessage({ text: { type: 'plain_text', text: 'Charts.' }, files }));
  await chat.open();
  const images = chat.messages().flatMap((message) => message.querySelectorAll('img'));
  const loading = () => images.map((image) => image.getAttribute('src')?.slice(-2) ?? null);
  const inView = () => seen(images.filter((target) => watched.includes(target)).map((target) => ({ target, isIntersecting: true })));
  inView();
  assert.deepEqual(loading(), ['a1', 'b2', null]);
  const done = (images[0] as unknown as { onload: (() => void) | null }).onload!;
  done.call(images[0]);
  assert.deepEqual(loading(), ['a1', 'b2', 'c3']);

  chat.server.say(agentMessage({ text: { type: 'plain_text', text: 'More.' }, files: [{ ...files[0]!, name: 'd4.png', token: `${'c0ffee'.repeat(8)}d4` }] }));
  await chat.poll();
  const more = chat.messages().at(-1)!.querySelectorAll('img')[0]!;
  chat.admin.agent = null;
  chat.admin.render();
  assert.equal(chat.part('panel').hidden, true);
  assert.equal(watched.includes(more), false, 'a hidden panel watches nothing');
  assert.equal(images[1]!.getAttribute('src'), null, 'a load under way is stopped');

  chat.admin.agent = PIPELINE;
  chat.admin.render();
  await settle();
  assert.equal(chat.part('panel').hidden, false);
  assert.ok(watched.includes(more) && watched.includes(images[1]!), 'shown again, the previews not yet loaded are watched again');
  assert.equal(images[0]!.getAttribute('src')?.slice(-2), 'a1', 'a loaded preview is kept, not read again');
});
