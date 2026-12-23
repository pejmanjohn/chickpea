/**
 * The Triggers tab's own script (assets/admin-ui/triggers.js), driven as Admin
 * drives it: what it draws, what it asks the server, and what it keeps.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

import { eventFilterSchema } from '../src/events/filter.ts';
import { EVENT_SCHEMES } from '../src/events/schemes.ts';
import * as v from 'valibot';

type Answer = Record<string, any>;
interface Tab {
  load(agentId: string): Promise<void>;
  html(agentId: string): string;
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

async function tab(triggers: object[] = [TRIGGER], listed: object = {}) {
  const calls: { method: string; path: string; body: Answer; key: string }[] = [];
  const answers: (Answer | Error)[] = [];
  const focused: string[] = [];
  const window: Answer = {};
  runInNewContext(readFileSync('assets/admin-ui/triggers.js', 'utf8'), { window, setTimeout });
  const host = {
    api: async (path: string, options: Answer) => {
      if (!options.method) return { available: true, triggers, connections: [{ id: 'connection_a', label: 'Tracker', personal: true }], ...listed };
      calls.push({ method: options.method, path, body: JSON.parse(options.body), key: options.headers['idempotency-key'] });
      const answer = answers.shift() ?? {};
      if (answer instanceof Error) throw answer;
      return answer;
    },
    render: () => {}, esc: (value: unknown) => String(value ?? '').replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`), icon: () => '', date: () => 'Dec 1',
    timezone: () => 'Europe/Paris', focus: (id: string) => focused.push(id), channels: () => [{ id: 'C_OPEN', name: 'triage' }, { id: 'C_TWO', name: 'two' }],
  };
  const it = window.ChickpeaTriggers.attach(host) as Tab;
  await it.load('agent_a');
  const at = (attributes: Record<string, string> = {}) => ({ getAttribute: (name: string) => attributes[name] ?? null });
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  const click = async (action: string, attributes?: Record<string, string>) => { assert.equal(it.click(action, at(attributes)), true); await settle(); };
  const type = (action: string, value: string, more: object = {}, attributes: Record<string, string> = {}) =>
    it.input(action, { value, ...more, ...at(attributes) });
  const refuse = (message?: string) => answers.push(Object.assign(new Error('refused'), message ? { serverMessage: message } : {}));
  return { it, calls, answers, focused, click, type, refuse, html: () => it.html('agent_a') };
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

test('where triggers are not available there is nothing to press, and every sender the server knows is offered', async () => {
  const { html } = await tab([], { available: false });
  assert.match(html(), /aren't available in this workspace yet/);
  assert.doesNotMatch(html(), /trigger-new/);
  const offered = await tab([]);
  await offered.click('trigger-new');
  const senders = offered.html().match(/id="trigger-sender"[\s\S]*?<\/select>/)![0];
  assert.deepEqual([...senders.matchAll(/value="([^"]+)"/g)].map(([, sender]) => sender).sort(), [...EVENT_SCHEMES].sort());
});
