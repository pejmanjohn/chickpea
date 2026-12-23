/**
 * The Triggers tab's own script (assets/admin-ui/triggers.js), driven as Admin
 * drives it: what it draws, what it asks the server, and what it keeps.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

import { eventFilterSchema } from '../src/events/filter.ts';
import { EVENT_SCHEMES, readSampleEvent } from '../src/events/schemes.ts';
import * as v from 'valibot';

type Answer = Record<string, any>;
interface Tab {
  load(agentId: string): Promise<void>;
  html(agentId: string): string;
  show(agentId: string): void;
  dirty(agentId: string): boolean;
  click(action: string, target: unknown): boolean;
  input(action: string, target: unknown): boolean;
  count(agentId: string): number;
}

const TRIGGER = {
  id: 'trigger_1', version: 4, status: 'active', needs: null, lastRunAt: null, channel: { id: 'C_OPEN', name: 'triage' }, name: 'Triage <b>issues</b>',
  task: 'Say what it is about.', sender: 'github', filter: { types: ['issues.opened'], conditions: [] }, groupBy: null, connectionAccountIds: ['connection_a'],
  secretVersion: 'cs_1', address: 'https://chickpea.example/webhooks/trigger_1',
  actions: { edit: true, replaceSecret: true, pause: true, resume: false, delete: true },
};

async function tab(triggers: object[] = [TRIGGER], listed: object = {}, billed = false) {
  const calls: { method: string; path: string; body: Answer; key: string }[] = [];
  const answers: (Answer | Error | Promise<Answer>)[] = [];
  /** What the server lists now, and what holds the next list back. */
  const server: { triggers: object[]; hold?: Promise<void> | undefined } = { triggers };
  const focused: string[] = [];
  const drawn = { times: 0 };
  const window: Answer = {};
  runInNewContext(readFileSync('assets/admin-ui/triggers.js', 'utf8'), { window, setTimeout });
  const host = {
    api: async (path: string, options: Answer) => {
      if (!options.method) {
        const listing = { triggers: server.triggers };
        await server.hold;
        return { available: true, ...listing, connections: [{ id: 'connection_a', label: 'Tracker', personal: true }], ...listed };
      }
      calls.push({ method: options.method, path, body: JSON.parse(options.body), key: options.headers['idempotency-key'] });
      const answer = answers.shift() ?? {};
      if (answer instanceof Error) throw answer;
      return answer;
    },
    render: () => { drawn.times += 1; }, esc: (value: unknown) => String(value ?? '').replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`), icon: () => '', date: () => 'Dec 1',
    billed, timezone: () => 'Europe/Paris', focus: (id: string) => focused.push(id), channels: () => [{ id: 'C_OPEN', name: 'triage' }, { id: 'C_TWO', name: 'two' }],
  };
  const it = window.ChickpeaTriggers.attach(host) as Tab;
  it.show('agent_a');
  await it.load('agent_a');
  const at = (attributes: Record<string, string> = {}) => ({ getAttribute: (name: string) => attributes[name] ?? null });
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  const click = async (action: string, attributes?: Record<string, string>) => { assert.equal(it.click(action, at(attributes)), true); await settle(); };
  const type = (action: string, value: string, more: object = {}, attributes: Record<string, string> = {}) =>
    it.input(action, { value, ...more, ...at(attributes) });
  const refuse = (message?: string, code = 'refused') => answers.push(Object.assign(new Error(code), message ? { serverMessage: message } : {}));
  return { it, server, settle, calls, answers, focused, drawn, click, type, refuse, html: () => it.html('agent_a') };
}

test('a trigger is made from what was typed, and its secret is shown until the person is done', async () => {
  const { click, type, calls, answers, html, focused, it } = await tab([]);
  assert.match(html(), /No triggers/);
  await click('trigger-new');
  await click('trigger-form-save');
  assert.match(html(), /Give this trigger a name\./);
  assert.deepEqual([calls, focused.at(-1)], [[], 'trigger-name'], 'a slip is told without asking the server');
  type('trigger-name', ' Triage '); type('trigger-task', 'Say what it is about.'); type('trigger-channel', 'C_TWO');
  type('trigger-types', 'issues.opened, pull_request.*'); type('trigger-connection', 'connection_a', { value: 'connection_a', checked: true });
  await click('trigger-condition-add');
  type('trigger-condition-path', 'issue.number', {}, { 'data-at': '0' }); type('trigger-condition-value', '7', {}, { 'data-at': '0' });
  assert.match(html(), /value=" Triage "/, 'a redraw keeps what was typed');
  answers.push({ trigger: TRIGGER, secret: 'the-secret' });
  await click('trigger-form-save');
  assert.deepEqual(calls.map(({ method, path, body }) => ({ method, path, body })), [{ method: 'POST', path: '/admin/api/agents/agent_a/triggers', body: {
    name: 'Triage', task: 'Say what it is about.', groupBy: null, connectionAccountIds: ['connection_a'], sender: 'github', channelId: 'C_TWO', timezone: 'Europe/Paris',
    filter: { types: ['issues.opened', 'pull_request.*'], conditions: [{ path: 'issue.number', op: 'is', value: '7' }] } } }]);
  assert.ok(v.is(eventFilterSchema, calls[0]!.body.filter), 'the server takes such a filter');
  assert.match(html(), /the-secret/);
  await click('trigger-setup-done');
  assert.doesNotMatch(html(), /the-secret/);
  assert.equal(it.count('agent_a'), 1);
});

test('a request that failed is repeated with its key, and one that asks for something else has a new one', async () => {
  const { click, type, calls, refuse, answers, html } = await tab([]);
  await click('trigger-new');
  type('trigger-name', 'Triage'); type('trigger-task', 'Look.'); type('trigger-channel', 'C_OPEN');
  refuse(); await click('trigger-form-save');
  assert.match(html(), /could not be saved\. Try again/);
  refuse('Add this Agent to the Channel first.'); await click('trigger-form-save');
  assert.match(html(), /Add this Agent to the Channel first\./, 'the server\'s own words are used');
  type('trigger-task', 'Look again.');
  answers.push({ trigger: TRIGGER, secret: 's' }); await click('trigger-form-save');
  const [first, second, third] = calls.map(({ key }) => key);
  assert.equal(first, second);
  assert.notEqual(second, third);
});

test('an edit and a new secret name what they replace', async () => {
  const { click, type, calls, answers } = await tab();
  await click('trigger-edit', { 'data-trigger-id': 'trigger_1' });
  type('trigger-task', 'Something else.');
  answers.push({ trigger: { ...TRIGGER, version: 5 } }); await click('trigger-form-save');
  await click('trigger-setup', { 'data-trigger-id': 'trigger_1' });
  answers.push({ trigger: { ...TRIGGER, version: 5, secretVersion: 'cs_2' }, secret: 'new' }); await click('trigger-secret-save');
  answers.push({ trigger: { ...TRIGGER, version: 5, secretVersion: 'cs_3' }, secret: 'newer' }); await click('trigger-secret-save');
  await click('trigger-setup-done');
  answers.push({ deleted: 'trigger_1' });
  await click('trigger-delete-ask', { 'data-trigger-id': 'trigger_1' });
  await click('trigger-control', { 'data-trigger-id': 'trigger_1', 'data-control': 'delete' });
  assert.deepEqual(calls.map(({ method, path, body }) => [method, path.split('/triggers/')[1], body.expectedVersion ?? body.expectedSecretVersion]), [
    ['PUT', 'trigger_1', 4], ['POST', 'trigger_1/secret', 'cs_1'], ['POST', 'trigger_1/secret', 'cs_2'], ['POST', 'trigger_1/control', 5]]);
  assert.ok(!('sender' in calls[0]!.body) && !('channelId' in calls[0]!.body), 'an edit does not move it');
});

test('a sender that makes its own secret is asked for it after the address is given', async () => {
  const stripe = { ...TRIGGER, sender: 'stripe', status: 'needs_attention', needs: 'secret', secretVersion: null };
  const { click, type, calls, answers, html } = await tab([stripe]);
  assert.match(html(), /takes no events until its signing secret is saved/);
  await click('trigger-setup', { 'data-trigger-id': 'trigger_1' });
  assert.match(html(), /webhooks\/trigger_1/);
  await click('trigger-secret-save');
  assert.match(html(), /Paste the signing secret first\./);
  type('trigger-secret', ' whsec_pasted ');
  answers.push({ trigger: { ...stripe, status: 'active', needs: null, secretVersion: 'cs_1' } }); await click('trigger-secret-save');
  assert.deepEqual(calls.map(({ body }) => body), [{ expectedSecretVersion: null, secret: 'whsec_pasted' }]);
  assert.doesNotMatch(html(), /whsec_pasted/, 'what was pasted leaves the page');
  assert.match(html(), /Stripe can send events now/);
});

const open = (attributes: object = {}) => ({ 'data-trigger-id': 'trigger_1', ...attributes });

test('a secret somebody else replaced is not replaced again until the person is told', async () => {
  const { click, calls, answers, refuse, server, html, it } = await tab();
  await click('trigger-setup', open());
  server.triggers = [{ ...TRIGGER, secretVersion: 'cs_theirs' }];
  await it.load('agent_a');
  refuse('The secret was replaced since you opened this.', 'secret_changed'); await click('trigger-secret-save');
  assert.match(html(), /was replaced since you opened this/);
  answers.push({ trigger: { ...TRIGGER, secretVersion: 'cs_mine' }, secret: 'mine' }); await click('trigger-secret-save');
  assert.deepEqual(calls.map(({ body }) => body.expectedSecretVersion), ['cs_1', 'cs_theirs']);
});

test('a secret goes when the person looks elsewhere, and a form they typed in stays', async () => {
  const { click, type, answers, html, it, settle } = await tab();
  await click('trigger-setup', open());
  answers.push({ trigger: TRIGGER, secret: 'the-secret' }); await click('trigger-secret-save');
  assert.match(html(), /the-secret/);
  it.show('');
  assert.doesNotMatch(html(), /the-secret/, 'not even in a panel that is hidden');
  it.show('agent_a');
  let answer = (_: Answer) => {};
  answers.push(new Promise<Answer>((resolve) => { answer = resolve; }));
  await click('trigger-setup', open()); await click('trigger-secret-save');
  it.show('');
  answer({ trigger: TRIGGER, secret: 'too-late' }); await settle();
  it.show('agent_a');
  assert.doesNotMatch(html(), /too-late/);

  await click('trigger-new');
  assert.equal(it.dirty('agent_a'), false, 'an untouched form holds nobody');
  type('trigger-name', 'Half written');
  assert.equal(it.dirty('agent_a'), true);
  it.show(''); it.show('agent_a');
  assert.match(html(), /Half written/);
  type('trigger-task', 'Look.'); type('trigger-channel', 'C_OPEN');
  answers.push(new Promise<Answer>((resolve) => { answer = resolve; }));
  await click('trigger-form-save');
  it.show('');
  answer({ trigger: TRIGGER, secret: 'made-meanwhile' }); await settle();
  assert.doesNotMatch(html(), /made-meanwhile/);
  it.show('agent_a');
  await click('trigger-form-cancel');
  assert.equal(it.dirty('agent_a'), false);
});

test('an answer about another Agent does not change what a repeat of this one\'s request is', async () => {
  const { click, type, calls, answers, refuse, it, settle } = await tab();
  let answer = (_: Answer) => {};
  answers.push(new Promise<Answer>((resolve) => { answer = resolve; }));
  await click('trigger-control', open({ 'data-control': 'pause' }));
  it.show('agent_b'); await it.load('agent_b');
  await click('trigger-new');
  type('trigger-name', 'Triage'); type('trigger-task', 'Look.'); type('trigger-channel', 'C_OPEN');
  refuse(); await click('trigger-form-save');
  answer({ trigger: { ...TRIGGER, status: 'paused' } }); await settle();
  answers.push({ trigger: TRIGGER, secret: 's' }); await click('trigger-form-save');
  const made = calls.filter(({ path }) => path === '/admin/api/agents/agent_b/triggers');
  assert.equal(made.length, 2);
  assert.equal(made[0]!.key, made[1]!.key);
});

test('a change to one Agent that ends late neither stops another\'s list from showing nor leaves its own out of date', async () => {
  const { click, answers, html, it, server, settle } = await tab();
  let answer = (_: Answer) => {};
  answers.push(new Promise<Answer>((resolve) => { answer = resolve; }));
  await click('trigger-control', open({ 'data-control': 'pause' }));
  it.show('agent_b');
  let release = () => {};
  server.hold = new Promise((resolve) => { release = resolve; });
  const other = it.load('agent_b');
  answer({ trigger: { ...TRIGGER, status: 'paused' } }); await settle();
  release(); await other;
  assert.doesNotMatch(it.html('agent_b'), /Loading/);

  const again = await tab();
  again.answers.push(new Promise<Answer>((resolve) => { answer = resolve; }));
  await again.click('trigger-control', open({ 'data-control': 'delete' }));
  again.it.show(''); again.it.show('agent_a'); await again.it.load('agent_a');
  again.server.triggers = [];
  answer({ deleted: 'trigger_1' }); await again.settle();
  assert.match(again.html(), /No triggers/);
  assert.doesNotMatch(html(), /Triage/, 'and the first page now shows the other Agent');
});

test('an open form and an open setup page draw when their trigger is hidden or gone', async () => {
  const { click, html, it, server } = await tab();
  const hidden = { ...TRIGGER, channel: null, name: null, sender: undefined, filter: undefined, actions: { edit: false, replaceSecret: false, pause: true, resume: false, delete: true } };
  for (const [action, shows] of [['trigger-edit', /Edit trigger/], ['trigger-setup', /Connect Triage/]] as const) {
    server.triggers = [TRIGGER]; await it.load('agent_a');
    await click(action, open());
    for (const listed of [[hidden], []]) {
      server.triggers = listed; await it.load('agent_a');
      assert.match(html(), shows);
    }
    await click(action === 'trigger-edit' ? 'trigger-form-cancel' : 'trigger-setup-done');
  }
});

test('a list read before a change does not undo it on the page', async () => {
  const { click, answers, html, it, server, settle } = await tab();
  let release = () => {};
  server.hold = new Promise((resolve) => { release = resolve; });
  const old = it.load('agent_a');
  server.hold = undefined;
  answers.push({ deleted: 'trigger_1' });
  await click('trigger-control', open({ 'data-control': 'delete' }));
  release(); await old; await settle();
  assert.match(html(), /No triggers/);
});

test('an edit survives a pause made elsewhere, and does not silently overwrite somebody\'s own edit', async () => {
  const { click, type, calls, answers, refuse, html, server } = await tab();
  await click('trigger-edit', open());
  type('trigger-task', 'My words.');
  server.triggers = [{ ...TRIGGER, version: 5, status: 'paused' }];
  refuse('Changed.', 'routine_version_conflict'); await click('trigger-form-save');
  assert.match(html(), /paused or resumed since you opened it/);
  assert.match(html(), /My words\./);
  server.triggers = [{ ...TRIGGER, version: 6, task: 'Their words.' }];
  refuse('Changed.', 'routine_version_conflict'); await click('trigger-form-save');
  assert.match(html(), /Somebody else's changes/);
  assert.match(html(), /My words\./, 'nothing is lost until the person says so');
  await click('trigger-form-newer');
  assert.match(html(), /Their words\./);
  answers.push({ trigger: { ...TRIGGER, version: 7 } }); await click('trigger-form-save');
  assert.deepEqual(calls.map(({ body }) => body.expectedVersion), [4, 5, 6]);

  // Theirs, then theirs undone: what is offered is only ever the latest.
  await click('trigger-edit', open());
  type('trigger-task', 'Mine.');
  server.triggers = [{ ...TRIGGER, version: 8, task: 'Theirs.' }];
  refuse('Changed.', 'routine_version_conflict'); await click('trigger-form-save');
  assert.match(html(), /show theirs/);
  server.triggers = [{ ...TRIGGER, version: 9 }];
  refuse('Changed.', 'routine_version_conflict'); await click('trigger-form-save');
  assert.doesNotMatch(html(), /show theirs/);
  answers.push({ trigger: { ...TRIGGER, version: 10 } }); await click('trigger-form-save');
  assert.equal(calls.at(-1)!.body.expectedVersion, 9);
});

test('an event is checked against the form as it stands, before anything is saved', async () => {
  const { click, type, calls, answers, html, focused, drawn, it, refuse } = await tab([]);
  await click('trigger-new');
  await click('trigger-sample-open');
  assert.equal(it.dirty('agent_a'), false, 'a look at a sample is nothing to save');
  type('trigger-types', 'issues.closed'); type('trigger-group', 'issue.number');
  await click('trigger-condition-add');
  type('trigger-condition-path', 'issue.state', {}, { 'data-at': '0' });
  await click('trigger-sample-check');
  assert.match(html(), /Say what the field is compared with\./);
  assert.deepEqual([calls.length, focused.at(-1)], [0, 'trigger-condition-value-0']);
  type('trigger-condition-value', '<shut>', {}, { 'data-at': '0' });
  answers.push({ starts: false, type: { name: 'issues.opened', wanted: false }, conditions: [{ holds: false, missing: false }], grouped: true });
  await click('trigger-sample-check');
  const { method, path, body } = calls[0]!;
  assert.deepEqual([method, path, body.sender, body.groupBy, body.eventName, JSON.parse(body.event).issue.number, body.filter], ['POST', '/admin/api/agents/agent_a/triggers/check',
    'github', 'issue.number', 'issues', 1347, { types: ['issues.closed'], conditions: [{ path: 'issue.state', op: 'is', value: '<shut>' }] }]);
  const refusal = /would be ignored\.<.*It is called issues\.opened, which isn't one of the events you chose\..*\u201cissue\.state is &#60;shut&#62;\u201d isn't true of it\./;
  assert.match(html(), refusal);
  assert.equal(focused.at(-1), 'trigger-sample-check');
  type('trigger-name', 'Triage');
  assert.match(html(), refusal, 'its name decides nothing');
  const before = drawn.times;
  type('trigger-types', 'issues.opened');
  assert.equal(drawn.times, before + 1, 'the page is drawn again, or the old answer would stay on it');
  assert.doesNotMatch(html(), /would be ignored/, 'an answer about another filter is not shown');
  type('trigger-types', 'issues.opened ');
  assert.equal(drawn.times, before + 1, 'and only once, not at every key');

  answers.push({ starts: false, type: { name: 'issues.opened', wanted: true }, conditions: [{ holds: false, missing: true }], grouped: true });
  await click('trigger-sample-check');
  assert.match(html(), /<ul><li>It has no issue\.state\.<\/li><\/ul>/);
  await click('trigger-condition-remove', { 'data-at': '0' });
  for (const [answer, said] of [[{ grouped: true }, /would start a run\.<\/strong> Later events with the same issue\.number would share its Slack thread\./],
    [{ grouped: false }, /It has nothing to group by in issue\.number, so it would be handled on its own\./],
    [{ starts: false, ping: true }, /about the webhook itself, not an event in GitHub\. It starts nothing\./],
    [{ starts: false, type: { name: 'other', wanted: false } }, /Chickpea counts it as other, which isn't one of the events you chose\./]] as const) {
    answers.push({ starts: true, type: { name: 'issues.opened', wanted: true }, conditions: [], ...answer });
    await click('trigger-sample-check');
    assert.match(html(), said);
  }
  refuse('That isn\'t JSON.'); type('trigger-sample-event', 'nonsense'); await click('trigger-sample-check');
  assert.match(html(), /That isn't JSON\./);
  assert.match(html(), />nonsense<\/textarea>/);
  type('trigger-sample-event', '{}');
  assert.doesNotMatch(html(), /That isn't JSON/, 'an error about another event is not shown');
  answers.push({ starts: true, type: { name: 'issues.opened', wanted: true }, conditions: [], grouped: true });
  await click('trigger-sample-check');
  assert.match(html(), /would start a run/);
  await click('trigger-condition-add');
  assert.doesNotMatch(html(), /would start a run/, 'nor an answer from before a condition was begun');
  assert.equal(calls.filter(({ path: at }) => !at.endsWith('/check')).length, 0);
});

test('every sender\'s samples name an event it could send, and a person can paste their own', async () => {
  const { click, type, calls, html, focused } = await tab([]);
  await click('trigger-new');
  await click('trigger-sample-open');
  const named: string[] = [];
  for (const sender of EVENT_SCHEMES) {
    type('trigger-sender', sender);
    for (const at of [...html().matchAll(/<option value="(\d)"/g)].map(([, value]) => value!)) {
      type('trigger-sample', at);
      await click('trigger-sample-check');
      const { body } = calls.at(-1)!;
      assert.equal(body.sender, sender);
      const read = readSampleEvent(sender, body.eventName, body.event);
      named.push(read.kind === 'event' ? read.type : `${sender}: ${read.kind}`);
    }
  }
  assert.deepEqual(named, ['order.created', 'issues.opened', 'pull_request.opened', 'charge.dispute.created', 'invoice.payment_failed', 'issue.created', 'event_alert.triggered',
    'Issue.create', 'Comment.create', 'zen:event-type:ticket.created']);
  type('trigger-sender', 'github'); type('trigger-sample', 'own');
  const asked = calls.length;
  await click('trigger-sample-check');
  assert.deepEqual([calls.length, focused.at(-1)], [asked, 'trigger-sample-name']);
  type('trigger-sample-name', ' release '); await click('trigger-sample-check');
  assert.deepEqual([calls.length, focused.at(-1)], [asked, 'trigger-sample-event']);
  type('trigger-sample-event', '{"action":"published"}'); await click('trigger-sample-check');
  assert.deepEqual([calls.at(-1)!.body.eventName, calls.at(-1)!.body.event], ['release', '{"action":"published"}']);
});

test('a condition is sent as it was typed, spaces and all', async () => {
  const { click, type, calls, answers } = await tab();
  answers.push({ trigger: TRIGGER });
  await click('trigger-edit', open()); await click('trigger-condition-add');
  type('trigger-condition-path', ' issue.title ', {}, { 'data-at': '0' }); type('trigger-condition-value', ' urgent ', {}, { 'data-at': '0' });
  await click('trigger-form-save');
  assert.deepEqual(calls[0]!.body.filter.conditions, [{ path: 'issue.title', op: 'is', value: ' urgent ' }]);
});

test('each action leaves the keyboard somewhere, and what it lands on can be told apart', async () => {
  const { click, answers, html, focused, refuse } = await tab();
  await click('trigger-setup', open());
  assert.equal(focused.at(-1), 'trigger-address');
  answers.push({ trigger: TRIGGER, secret: 'new' }); await click('trigger-secret-save');
  assert.equal(focused.at(-1), 'trigger-issued');
  assert.deepEqual([...html().matchAll(/>Copy<span class="sr-only"> ([^<]+)/g)].map(([, name]) => name), ['address', 'signing secret']);
  await click('trigger-setup-done');
  answers.push({ trigger: { ...TRIGGER, version: 5, status: 'paused', actions: { ...TRIGGER.actions, pause: false, resume: true } } });
  await click('trigger-control', open({ 'data-control': 'pause' }));
  assert.equal(focused.at(-1), 'trigger-control-trigger_1');
  assert.match(html(), /id="trigger-control-trigger_1"[^>]*data-control="resume"/);
  await click('trigger-edit', open());
  assert.match(html(), /id="trigger-connection-connection_a"/, 'a redraw can put the focus back');
  refuse(); await click('trigger-form-save');
  assert.equal(focused.at(-1), 'trigger-form-save', 'after a failure too');
});

test('a row shows only what the server let this person see and do, and none of it as markup', async () => {
  const hidden = { id: 'trigger_2', version: 1, status: 'active', needs: null, lastRunAt: null, channel: null, name: null,
    actions: { edit: false, replaceSecret: false, pause: true, resume: false, delete: true } };
  const { html, it } = await tab([hidden, TRIGGER]);
  const [first, second] = html().split('</article>');
  assert.match(first!, /Restricted trigger/);
  assert.deepEqual([...first!.matchAll(/data-action="([^"]+)"/g)].map(([, action]) => action).filter((action) => action !== 'trigger-new'), ['trigger-control', 'trigger-delete-ask']);
  assert.match(second!, /trigger-edit/);
  assert.doesNotMatch(html(), /<b>issues/);
  assert.match(it.html('agent_b'), /Loading/, 'one Agent\'s triggers are never drawn for another');
  assert.equal(it.count('agent_b'), 0);
});

test('what a post counts as is said where a plan is sold, and nowhere else', async () => {
  for (const billed of [true, false]) {
    const { html, click } = await tab([TRIGGER], {}, billed);
    assert.equal(html().includes('Each run that posts a result counts as one task.'), billed);
    await click('trigger-new');
    assert.equal(html().includes('A run that posts a result counts as one task. A run with nothing to report doesn\'t.'), billed);
  }
});

test('where triggers are not available there is nothing to press, and every sender the server knows is offered', async () => {
  const { html } = await tab([], { available: false });
  assert.match(html(), /aren't available in this workspace yet/);
  assert.doesNotMatch(html(), /trigger-new/);
  const offered = await tab([]);
  await offered.click('trigger-new');
  const senders = offered.html().match(/id="trigger-sender"[\s\S]*?<\/select>/)![0];
  assert.deepEqual([...senders.matchAll(/value="([^"]+)"/g)].map(([, sender]) => sender).sort(), [...EVENT_SCHEMES].sort());
});
