/**
 * The Triggers tab's own script (assets/admin-ui/triggers.js), driven as Admin
 * drives it: what it draws, what it asks the server, and what it keeps.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

import { correlationHash, eventFilterSchema, explainEventFilter, matchesEventFilter } from '../src/events/filter.ts';
import { EVENT_SCHEMES, readSampleEvent } from '../src/events/schemes.ts';
import * as v from 'valibot';

type Answer = Record<string, any>;
interface Happening { id: string; says: string; gives?: string; name: string; types: string[]; conditions: object[]; groupBy: string; repeats?: boolean; fields: [string, string][]; sample: { title: string; name?: string; event: object } }
interface Sender { label: string; docs: string; page?: string; reads?: string; issued?: boolean; happens: Happening[] }
interface Tab {
  load(agentId: string): Promise<void>;
  html(agentId: string): string;
  dialog(agentId: string): string;
  escape(): void;
  show(agentId: string): void;
  dirty(agentId: string): boolean;
  click(action: string, target: unknown): boolean;
  input(action: string, target: unknown): boolean;
  count(agentId: string): number;
}

const TRIGGER = {
  id: 'trigger_1', version: 4, status: 'active', needs: null, lastRunAt: null, channel: { id: 'C_OPEN', name: 'triage' }, name: 'Triage <b>issues</b>',
  task: 'Say what it is about.', sender: 'github', filter: { types: ['issues.opened'], conditions: [] }, groupBy: null, connectionAccountIds: ['connection_a'],
  secretVersion: 'cs_1', connected: true, address: 'https://chickpea.example/webhooks/trigger_1',
  actions: { edit: true, replaceSecret: true, pause: true, resume: false, delete: true },
};

async function tab(triggers: object[] = [TRIGGER], listed: object = {}, billed = false) {
  const calls: { method: string; path: string; body: Answer; key: string }[] = [];
  const answers: (Answer | Error | Promise<Answer>)[] = [];
  /** What the server lists now, and what holds the next list back. */
  const server: { triggers: object[]; hold?: Promise<void> | undefined } = { triggers };
  const channels = [{ id: 'C_OPEN', name: 'triage' }, { id: 'C_TWO', name: 'two' }];
  const focused: string[] = [];
  const polled: string[] = [];
  const drawn = { times: 0 };
  const opened: string[] = [];
  const window: Answer = { open: (url: string) => opened.push(url) };
  /** What the tab asked to do later. A test runs it when it wants the time to have passed. */
  const later: (() => void)[] = [];
  runInNewContext(readFileSync('assets/admin-ui/triggers.js', 'utf8'), { window, setTimeout: (work: () => void) => later.push(work) });
  const host = {
    api: async (path: string, options: Answer) => {
      if (/\/(?:preview\/[^/]+|connected)$/.test(path)) {
        polled.push(path);
        const answer = answers.shift() ?? {};
        if (answer instanceof Error) throw answer;
        return answer;
      }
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
    billed, timezone: () => 'Europe/Paris', focus: (id: string) => focused.push(id), logo: (id: string) => `<logo ${id}>`, agent: () => ({ name: 'Scout', avatar: 'https://chickpea.example/scout.png' }), channels: () => channels,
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
  const pass = async () => { for (const work of later.splice(0)) work(); await settle(); };
  /** From the page a new trigger or an edit is on, to its task. Null names every event. */
  const happens = async (id: string | null, names = '') => {
    if (/id="trigger-task"/.test(it.dialog('agent_a') || it.dialog('agent_b'))) await click('trigger-back');
    if (id) return click('trigger-happening', { 'data-happening': id });
    type('trigger-types', names);
    await click('trigger-named');
  };
  const make = async (app = 'github', id: string | null = 'issue_opened', names = '') => {
    await click('trigger-new'); await click('trigger-app', { 'data-app': app }); await happens(id, names);
  };
  return { it, server, settle, channels, happens, make, opened, polled, later, pass, senders: JSON.parse(JSON.stringify(window.ChickpeaTriggers.SENDERS)) as Record<string, Sender>, calls, answers, focused, drawn, click, type, refuse, html: () => it.html('agent_a') + it.dialog('agent_a') };
}

test('a trigger is made a page at a time: the app, what happens, the task, and then connecting it', async () => {
  const { click, type, calls, answers, html, focused, it } = await tab([]);
  assert.match(html(), /No triggers/);
  assert.equal(it.dialog('agent_a'), '');
  await click('trigger-new');
  const step = () => /<li class="on" aria-current="step"><div><i>(\d)<\/i><span>(\w+)</.exec(html())!.slice(1).join(' ');
  assert.equal(step(), '1 App');
  assert.match(html(), /Which app\?<\/h3>[\s\S]*data-app="github"><logo github><span>GitHub<[\s\S]*Something else/);
  await click('trigger-app', { 'data-app': 'github' });
  assert.equal(step(), '2 Event');
  assert.match(html(), /What happens in GitHub\?[\s\S]*<b>A pull request is merged<\/b><small>Scout writes one line that support can pass on</);
  await click('trigger-happening', { 'data-happening': 'pull_merged' });
  assert.equal(step(), '3 Task');
  assert.match(html(), /When <b>a pull request is merged<\/b> in GitHub/);
  assert.match(html(), />Write one line that support can pass on to customers\.<\/textarea>/, 'the task is written already');
  assert.doesNotMatch(html(), /pull_request\.closed|pull_request\.number|X-GitHub-Event/, 'nothing has to be looked up');
  assert.deepEqual(focused.splice(0), Array(3).fill('trigger-page'), 'each page is read from its start');
  await click('trigger-form-save');
  assert.match(html(), /Choose the Channel it posts in\./);
  assert.deepEqual([calls, focused.at(-1)], [[], 'trigger-channel'], 'a slip is told without asking the server');
  type('trigger-task', ' Tell support. '); type('trigger-channel', 'C_TWO');
  await click('trigger-condition-add');
  type('trigger-condition-value', 'bug', {}, { 'data-at': '0' }); type('trigger-connection', 'connection_a', { value: 'connection_a', checked: true });
  answers.push({ trigger: { ...TRIGGER, connected: false }, secret: 'the-secret' });
  await click('trigger-form-save');
  assert.deepEqual(calls.map(({ method, path, body }) => ({ method, path, body })), [{ method: 'POST', path: '/admin/api/agents/agent_a/triggers', body: {
    name: 'Merged pull requests in GitHub', task: 'Tell support.', groupBy: 'pull_request.id', connectionAccountIds: ['connection_a'], sender: 'github', channelId: 'C_TWO', timezone: 'Europe/Paris',
    filter: { types: ['pull_request.closed'], conditions: [{ path: 'pull_request.merged', op: 'is', value: 'true' }, { path: 'pull_request.labels.name', op: 'is', value: 'bug' }] } } }]);
  assert.ok(v.is(eventFilterSchema, calls[0]!.body.filter), 'the server takes such a filter');
  assert.equal(step(), '4 Connect');
  assert.doesNotMatch(html(), /data-action="trigger-step"/, 'it is made, so there is no way back');
  assert.match(html(), /the-secret/);
  await click('trigger-setup-done');
  assert.doesNotMatch(html(), /the-secret|role="dialog"/);
  assert.equal(it.count('agent_a'), 1);
});

test('going back changes a choice, brings its own task with it, and keeps the words a person wrote', async () => {
  const { click, type, html, it, happens, make } = await tab([]);
  const task = () => /id="trigger-task"[^>]*>([^<]*)</.exec(html())![1];
  await make('github', 'issue_opened');
  assert.equal(it.dirty('agent_a'), false, 'what is only chosen is no loss');
  await click('trigger-step', { 'data-step': 'app' });
  await click('trigger-app', { 'data-app': 'stripe' });
  assert.equal(it.dirty('agent_a'), false);
  assert.doesNotMatch(html(), /aria-current="true"/, 'nothing is chosen there yet');
  await happens('disputed');
  assert.equal(task(), 'Say how much it\'s for, why it\'s disputed and what we need to send.');
  assert.equal(it.dirty('agent_a'), false);
  await click('trigger-back');
  assert.match(html(), /data-happening="disputed" aria-current="true"/);
  await click('trigger-happening', { 'data-happening': 'disputed' });
  type('trigger-task', 'Tell Sam.');
  assert.equal(it.dirty('agent_a'), true);
  await happens('subscribed');
  assert.equal(task(), 'Tell Sam.');
  assert.equal(it.dirty('agent_a'), true, 'and they are still there to lose');
});

test('Escape closes the dialog, but not over words that would be lost', async () => {
  const { click, type, html, it, focused, make } = await tab();
  await make();
  it.escape();
  assert.equal(it.dialog('agent_a'), '');
  assert.equal(focused.at(-1), 'trigger-new');
  await make();
  type('trigger-task', 'Half written');
  it.escape();
  assert.match(html(), /Half written[\s\S]*Finish this trigger or close it first\. Closing it throws away what you wrote\./);
  await click('trigger-form-cancel');
  assert.equal(it.dialog('agent_a'), '');
  for (const action of ['trigger-edit', 'trigger-setup']) {
    await click(action, open());
    it.escape();
    assert.equal(it.dialog('agent_a'), '');
    assert.equal(focused.at(-1), `${action}-trigger_1`, 'back to what opened it');
  }
});

test('events are named exactly, or all of them are taken', async () => {
  const { click, type, html, focused, calls, make, happens } = await tab([]);
  await click('trigger-new'); await click('trigger-app', { 'data-app': 'github' });
  assert.doesNotMatch(html(), /id="trigger-types"/);
  await click('trigger-naming');
  assert.equal(focused.at(-1), 'trigger-types');
  assert.match(html(), /Leave it empty to start on every event\. GitHub doesn't sign event names/);
  type('trigger-types', 'release published!'); await click('trigger-named');
  assert.match(html(), /Separate event names with commas\./);
  assert.equal(focused.at(-1), 'trigger-types');
  type('trigger-types', 'release.published, release.*'); await click('trigger-named');
  assert.match(html(), /When <b>release\.published, release\.\*<\/b> arrives from GitHub/);
  await click('trigger-try');
  assert.deepEqual(calls.at(-1)!.body.filter.types, ['release.published', 'release.*']);
  await happens(null, '');
  assert.match(html(), /When <b>anything happens<\/b> in GitHub/);
  await click('trigger-try');
  assert.deepEqual(calls.at(-1)!.body.filter.types, []);
  await click('trigger-form-cancel');
  await make('standard_webhooks', null, 'order.paid');
  assert.match(html(), /<logo standard_webhooks><p>When <b>order\.paid<\/b> arrives from your app/);
});

test('events that were being named are dropped by going back, and cannot be saved half written', async () => {
  const release = { ...TRIGGER, filter: { types: ['release.published'], conditions: [] } };
  const { click, type, html, it, calls, answers } = await tab([release]);
  await click('trigger-edit', open());
  for (const half of ['', 'not a name!']) {
    await click('trigger-back');
    assert.match(html(), /id="trigger-types" value="release\.published"/);
    type('trigger-types', half);
    assert.equal(it.dirty('agent_a'), true);
    await click('trigger-back');
    assert.match(html(), /When <b>release\.published<\/b> arrives from GitHub/);
    assert.equal(it.dirty('agent_a'), false);
  }
  type('trigger-task', 'Say it.');
  answers.push({ trigger: release }); await click('trigger-form-save');
  assert.deepEqual(calls.at(-1)!.body.filter, release.filter);
});

test('Escape does not lose event names, before or after they are gone on from', async () => {
  const { click, type, it, html } = await tab([]);
  await click('trigger-new'); await click('trigger-app', { 'data-app': 'github' }); await click('trigger-naming');
  type('trigger-types', 'release.published');
  for (const next of [true, false]) {
    it.escape();
    assert.match(html(), /Closing it throws away what you wrote\./);
    assert.match(html(), /release\.published/);
    if (next) await click('trigger-named');
  }
});

test('every event keeps the rules and the thread that its owner set', async () => {
  const shop = { ...TRIGGER, groupBy: 'repository.name', filter: { types: ['issues.opened'], conditions: [{ path: 'repository.name', op: 'is', value: 'shop' }] } };
  const { click, type, calls, answers, html } = await tab([shop]);
  await click('trigger-edit', open()); await click('trigger-back'); await click('trigger-naming');
  type('trigger-types', ''); await click('trigger-named');
  assert.match(html(), /value="shop"/, 'and shows them');
  answers.push({ trigger: shop }); await click('trigger-form-save');
  assert.deepEqual([calls.at(-1)!.body.filter, calls.at(-1)!.body.groupBy], [{ types: [], conditions: shop.filter.conditions }, 'repository.name']);
});

test('two things with one number in two repositories are two things', async () => {
  const { senders } = await tab([]);
  for (const { says, groupBy, sample } of senders.github!.happens.filter(({ gives }) => gives)) {
    const other = structuredClone(sample.event) as Answer;
    other.repository = { ...other.repository, name: 'site', full_name: 'octo-org/site' };
    for (const thing of ['issue', 'pull_request', 'workflow_run', 'comment']) if (other[thing]) other[thing].id += 1;
    assert.notEqual(correlationHash(groupBy, other), correlationHash(groupBy, sample.event as Answer), says);
  }
});

test('the options stay folded until they are wanted, and nothing set in them works unseen', async () => {
  const { click, type, html, make } = await tab([]);
  await make();
  const options = /class="trigger-options"/;
  assert.doesNotMatch(html(), options);
  await click('trigger-more');
  assert.match(html(), options);
  assert.match(html(), /aria-expanded="true">Fewer options/);
  await click('trigger-more');
  assert.doesNotMatch(html(), options);
  type('trigger-connection', 'connection_a', { value: 'connection_a', checked: true });
  assert.match(html(), options);
  assert.doesNotMatch(html(), /id="trigger-more"/, 'they cannot be folded over it');
  type('trigger-connection', 'connection_a', { value: 'connection_a', checked: false });
  assert.match(html(), options, 'nor do they fold under the pointer once it is taken back');
});

test('each app is one press away from where its webhooks are kept', async () => {
  const { click, type, html, opened, focused, senders } = await tab([{ ...TRIGGER, connected: false }]);
  await click('trigger-setup', open());
  for (const [written, to] of [
    ['acme/shop', 'acme/shop'], [' https://github.com/acme/shop.git ', 'acme/shop'], ['github.com/acme/shop/issues/7?a=b', 'acme/shop'], ['acme', 'organizations/acme'],
  ] as const) {
    type('trigger-repository', written); await click('trigger-repository-open');
    assert.equal(opened.pop(), `https://github.com/${to}/settings/hooks/new`, written);
  }
  for (const wrong of ['', 'https://evil.example/acme/shop', 'acme shop', '../login']) {
    type('trigger-repository', wrong); await click('trigger-repository-open');
    assert.deepEqual([opened.length, focused.at(-1)], [0, 'trigger-repository'], wrong);
    assert.match(html(), /Write the repository as owner\/name, such as acme\/shop\./);
  }
  for (const [sender, host] of [['stripe', 'dashboard.stripe.com'], ['linear', 'linear.app'], ['sentry', 'sentry.io']] as const) {
    const kit = await tab([{ ...TRIGGER, sender, filter: { types: senders[sender]!.happens[0]!.types, conditions: [] } }]);
    await kit.click('trigger-setup', open());
    assert.equal(new URL(new RegExp(`href="([^"]+)"[^>]*>Open ${senders[sender]!.label}<`).exec(kit.html())![1]!).host, host);
  }
});

test('another app, or another thing that happens, leaves behind what was said about the last', async () => {
  const { click, type, calls, make, happens } = await tab([]);
  await make();
  for (const [app, id, field] of [['stripe', 'disputed', 'data.object.reason'], [null, 'invoice_failed', 'data.object.customer_email']] as const) {
    await click('trigger-condition-add'); type('trigger-condition-value', 'x', {}, { 'data-at': '0' });
    if (app) { await click('trigger-step', { 'data-step': 'app' }); await click('trigger-app', { 'data-app': app }); }
    await happens(id);
    await click('trigger-condition-add'); type('trigger-condition-value', 'y', {}, { 'data-at': '0' });
    await click('trigger-try');
    assert.deepEqual(calls.at(-1)!.body.filter.conditions, [{ path: field, op: 'is', value: 'y' }]);
    assert.equal(calls.at(-1)!.body.groupBy, 'data.object.id');
    await click('trigger-condition-remove', { 'data-at': '0' });
  }
});

test('each thing that can happen takes its own example, as the server reads both', async () => {
  const { click, type, calls, html, senders, happens, answers } = await tab([], { preview: true,
    connections: ['granola', 'attio', 'notion'].map((service) => ({ id: `connection_${service}`, label: service, personal: false, service })) });
  await click('trigger-new');
  for (const sender of EVENT_SCHEMES) {
    if (sender !== EVENT_SCHEMES[0]) await click('trigger-step', { 'data-step': 'app' });
    await click('trigger-app', { 'data-app': sender });
    for (const happening of senders[sender]!.happens) {
      if (happening.id === 'other') continue;
      const what = `${sender}: ${happening.says}`;
      await happens(happening.id === 'any' ? null : happening.id);
      type('trigger-channel', 'C_OPEN');
      assert.equal(Boolean(happening.gives), happening.id !== 'any', `${what}: whoever chooses it is told what they get`);
      if (senders[sender]!.reads) {
        assert.doesNotMatch(html(), /See an example post/, `${what}: an example nobody can look up shows nothing`);
        await click('trigger-own-open'); type('trigger-own', JSON.stringify(happening.sample.event));
      } else assert.ok(html().includes(happening.sample.title.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`)), what);
      answers.push({ check: { ...CHECKED, starts: false, ping: true } });
      await click('trigger-try');
      const { body } = calls.at(-1)!;
      const read = readSampleEvent(sender, body.eventName, body.event);
      assert.ok(read.kind === 'event', what);
      assert.ok(v.is(eventFilterSchema, body.filter) && matchesEventFilter(body.filter, read.type, read.payload), `${what} takes its own example`);
      if (happening.id === 'any') continue;
      // PostHog sends only what was chosen there, by names that no type can hold.
      if (happening.id !== 'product_event') {
        if (happening.types.length) assert.deepEqual(happening.types, [read.type], `${what} is told from everything else the app sends`);
        else assert.ok(happening.conditions.length, `${what} is told from everything else by a field`);
        assert.equal(typeof correlationHash(happening.groupBy, read.payload), 'string', `${what} has its thread`);
      }
      for (const [name, path] of happening.fields) {
        const { conditions: [there] } = explainEventFilter({ types: [], conditions: [{ path, op: 'exists' }] }, read.type, read.payload);
        assert.ok(there!.holds, `${what}: ${name} is where it says`);
      }
    }
  }
});

test('a saved trigger is shown in words where there are any, and saved again it says what it said', async () => {
  const { senders } = await tab([]);
  const filters: [string, object, string | null, string][] = Object.entries(senders).flatMap(([sender, { happens }]) => happens.filter(({ id }) => id !== 'other').map((happening) =>
    [sender, { types: happening.types, conditions: happening.conditions }, happening.groupBy || null, happening.name] as [string, object, string | null, string]));
  filters.push(
    ['github', { types: ['issues.opened'], conditions: [{ path: 'issue.labels.name', op: 'is', value: 'bug' }, { path: 'issue.milestone.title', op: 'exists' }] }, null, 'New issues'],
    ['github', { types: ['issues.opened', 'pull_request.*'], conditions: [{ path: 'repository.name', op: 'is_not', value: ' shop ' }] }, 'sender.login', 'issues.opened, pull_request.*'],
    ['github', { types: ['pull_request.closed'], conditions: [] }, null, 'pull_request.closed'],
    ['github', { types: ['pull_request.closed'], conditions: [{ path: 'repository.name', op: 'is', value: 'shop' }, { path: 'pull_request.merged', op: 'is', value: 'true' }] }, null, 'pull_request.closed'],
    ['stripe', { types: ['invoice.*', 'a', 'b', 'c', 'd'], conditions: [] }, 'data.object.customer', 'invoice.*, a, b and 2 more']);
  for (const [sender, filter, groupBy, shown] of filters) {
    const { click, type, calls, html, it, answers } = await tab([{ ...TRIGGER, sender, filter, groupBy }]);
    assert.ok(html().includes(`>${shown}<`), shown);
    await click('trigger-edit', open());
    assert.equal(it.dirty('agent_a'), false, `${shown}: a look changes nothing`);
    type('trigger-task', 'Other words.');
    answers.push({ trigger: TRIGGER });
    await click('trigger-form-save');
    assert.deepEqual([calls.at(-1)!.body.filter, calls.at(-1)!.body.groupBy], [filter, groupBy], shown);
  }
});

test('a request that failed is repeated with its key, and one that asks for something else has a new one', async () => {
  const { click, type, calls, refuse, answers, html, make } = await tab([]);
  await make();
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

test('a sender that makes its own secret is asked for it among its own steps, and is then waited for', async () => {
  const stripe = { ...TRIGGER, sender: 'stripe', status: 'needs_attention', needs: 'secret', secretVersion: null, connected: false, filter: { types: ['charge.dispute.created'], conditions: [] } };
  const { click, type, calls, answers, html, later, pass, polled } = await tab([stripe]);
  assert.match(html(), /takes no events until its signing secret is saved/);
  await click('trigger-setup', { 'data-trigger-id': 'trigger_1' });
  assert.match(html(), /webhooks\/trigger_1/);
  assert.match(html(), /<b>Snapshot<\/b> format, not Thin, and select the event <b>charge\.dispute\.created<\/b>/, 'a thin event has nothing to go on');
  assert.match(html(), /Stripe can't get through until its secret is saved here\./);
  assert.equal(later.length, 0, 'so nobody waits for it yet');
  await click('trigger-secret-save');
  assert.match(html(), /Paste the signing secret first\./);
  type('trigger-secret', ' whsec_pasted ');
  answers.push({ trigger: { ...stripe, status: 'active', needs: null, secretVersion: 'cs_1' } }); await click('trigger-secret-save');
  assert.deepEqual(calls.map(({ body }) => body), [{ expectedSecretVersion: null, secret: 'whsec_pasted' }]);
  assert.doesNotMatch(html(), /whsec_pasted/, 'what was pasted leaves the page');
  assert.match(html(), /Waiting for Stripe's first message/);
  answers.push({ connected: false }, { connected: true });
  await pass();
  assert.match(html(), /Waiting for Stripe/);
  await pass();
  assert.deepEqual(polled, Array(2).fill('/admin/api/agents/agent_a/triggers/trigger_1/connected'));
  assert.match(html(), /Stripe is connected\. From now on, Scout starts when a payment is disputed\./);
  assert.match(html(), /id="trigger-setup-done"[^>]*>Done</);
  assert.equal(later.length, 0, 'and it is asked for no more');
});

test('connecting is waited for only while its page is open, through a lost answer, and not for ever', async () => {
  const waiting = { ...TRIGGER, connected: false };
  const { click, html, later, pass, polled, refuse, it, answers } = await tab([waiting]);
  assert.match(html(), /Nothing has come from GitHub yet\. Open Set up if it isn't connected\./);
  await click('trigger-setup', open());
  assert.match(html(), /tick <b>Issues<\/b>/, 'GitHub sends only pushes unless it is told');
  refuse(); await pass();
  assert.equal(later.length, 1, 'one lost answer is no end');
  for (let asked = 0; asked < 300 && later.length; asked += 1) await pass();
  assert.equal(polled.length, 200);
  assert.match(html(), /Nothing has come from GitHub yet, and this page has stopped looking\./);
  await click('trigger-watch');
  assert.match(html(), /Waiting for GitHub's first message/);
  assert.equal(later.length, 1);
  later.length = 0;
  await click('trigger-setup-done');
  await click('trigger-setup', open());
  it.show('');
  await pass();
  assert.equal(polled.length, 200, 'a page nobody looks at asks nothing');
  it.show('agent_a'); await click('trigger-setup', open());
  answers.push({ connected: true }); await pass();
  await click('trigger-setup-done');
  assert.doesNotMatch(html(), /Nothing has come from GitHub/, 'the list knows too');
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
  const { click, type, answers, html, it, settle, make } = await tab();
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

  await make();
  assert.equal(it.dirty('agent_a'), false, 'an untouched form holds nobody');
  type('trigger-task', 'Half written');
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
  const { click, type, calls, answers, refuse, it, settle, make } = await tab();
  let answer = (_: Answer) => {};
  answers.push(new Promise<Answer>((resolve) => { answer = resolve; }));
  await click('trigger-control', open({ 'data-control': 'pause' }));
  it.show('agent_b'); await it.load('agent_b');
  await make();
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
  for (const [action, shows] of [['trigger-edit', /id="trigger-name"/], ['trigger-setup', /Connect GitHub/]] as const) {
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

const CHECKED = { starts: true, type: { name: 'issues.opened', wanted: true }, conditions: [], grouped: true };
const button = (page: string) => /id="trigger-try"[^>]*>([^<]+)</.exec(page)![1];

test('where there are no previews, the example is held against the form, and an answer about another form is not shown', async () => {
  const { click, type, calls, answers, html, focused, drawn, it, refuse, make, happens } = await tab([]);
  await make();
  assert.doesNotMatch(html(), /id="trigger-try"/, 'an example that nothing narrows down has nothing to tell');
  await click('trigger-condition-add');
  assert.equal(button(html()), 'Check an example');
  await click('trigger-try');
  assert.match(html(), /Say what the label is compared with\./);
  assert.deepEqual([calls.length, focused.at(-1)], [0, 'trigger-condition-value-0']);
  type('trigger-condition-value', '<shut>', {}, { 'data-at': '0' });
  answers.push({ ...CHECKED, starts: false, conditions: [{ holds: false, missing: false }] });
  await click('trigger-try');
  const { method, path, body } = calls[0]!;
  assert.deepEqual([method, path, body.sender, body.groupBy, body.eventName, JSON.parse(body.event).issue.number, body.filter], ['POST', '/admin/api/agents/agent_a/triggers/check',
    'github', 'issue.id', 'issues', 1347, { types: ['issues.opened'], conditions: [{ path: 'issue.labels.name', op: 'is', value: '<shut>' }] }]);
  assert.match(html(), /Scout would ignore this one, because the label isn't \u201c&#60;shut&#62;\u201d\./);
  assert.equal(focused.at(-1), 'trigger-try');
  type('trigger-task', 'Triage');
  assert.match(html(), /would ignore this one/, 'its task decides nothing here');
  const before = drawn.times;
  type('trigger-condition-value', 'bug', {}, { 'data-at': '0' });
  assert.equal(drawn.times, before + 1, 'the page is drawn again, or the old answer would stay on it');
  assert.doesNotMatch(html(), /would ignore/);
  type('trigger-condition-value', 'bugs', {}, { 'data-at': '0' });
  assert.equal(drawn.times, before + 1, 'and only once, not at every key');
  for (const [op, holds, because] of [['is_not', { missing: false }, 'the label is \u201cbugs\u201d'], ['contains', { missing: false }, 'the label doesn\'t contain \u201cbugs\u201d'], ['exists', { missing: true }, 'it doesn\'t have the label'], ['exists', { missing: false }, 'the label is empty']] as const) {
    type('trigger-condition-op', 'is', {}, { 'data-at': '0' }); type('trigger-condition-op', op, {}, { 'data-at': '0' });
    answers.push({ ...CHECKED, starts: false, conditions: [{ holds: false, ...holds }] });
    await click('trigger-try');
    assert.ok(html().includes(`because ${because}.`), because);
  }
  type('trigger-condition-op', 'is', {}, { 'data-at': '0' });
  answers.push({ ...CHECKED, conditions: [{ holds: true }] }); await click('trigger-try');
  assert.match(html(), /Scout would take this one\./);
  answers.push({ starts: false, ping: true }); await click('trigger-try');
  assert.match(html(), /This is GitHub's own test\. It starts nothing\./);
  await happens('pull_merged');
  answers.push({ ...CHECKED, starts: false, conditions: [{ holds: false, missing: false }, { holds: true }] }); await click('trigger-try');
  assert.match(html(), /because it's another kind of event\./, 'a rule the words stand for is not told as one they wrote');
  refuse('That isn\'t JSON.'); await click('trigger-try');
  assert.match(html(), /That isn't JSON\./);
  assert.equal(calls.filter(({ path: at }) => !at.endsWith('/check')).length, 0);
  await click('trigger-form-cancel'); await click('trigger-new');
  assert.equal(it.dirty('agent_a'), false);
});

test('a person can try their own event, and one of those they named', async () => {
  const { click, type, calls, html, focused, answers, make, happens } = await tab([]);
  await make();
  await click('trigger-own-open');
  assert.equal(focused.at(-1), 'trigger-own');
  assert.match(html(), /id="trigger-own"[^>]*>\{[\s\S]*Login button does nothing/, 'the example, to change or to replace');
  type('trigger-own', ' '); await click('trigger-try');
  assert.deepEqual([calls.length, focused.at(-1)], [0, 'trigger-own']);
  type('trigger-own', '{"action":"opened"}'); type('trigger-own-name', 'pull_request');
  answers.push(CHECKED); await click('trigger-try');
  assert.deepEqual([calls.at(-1)!.body.eventName, calls.at(-1)!.body.event], ['pull_request', '{"action":"opened"}'], 'a real event may be another kind than was chosen, and only its header says so');
  await click('trigger-own-close'); await click('trigger-try');
  assert.equal(JSON.parse(calls.at(-1)!.body.event).issue.number, 1347);

  await happens(null, 'release.published');
  assert.equal(/id="trigger-own-open"[^>]*>([^<]+)</.exec(html())![1], 'Try it on an event', 'there is no example of it');
  await click('trigger-own-open');
  type('trigger-own', '{"action":"published"}'); await click('trigger-try');
  assert.equal(focused.at(-1), 'trigger-own-name');
  type('trigger-own-name', ' release ');
  answers.push(CHECKED); await click('trigger-try');
  assert.deepEqual([calls.at(-1)!.body.eventName, calls.at(-1)!.body.filter.types], ['release', ['release.published']]);
  await happens(null, ''); await click('trigger-own-open'); type('trigger-own', '{}'); await click('trigger-try');
  assert.equal(focused.at(-1), 'trigger-own-name', 'nor does everything say what one event is called');
  await happens(null, 'release.published');
  await click('trigger-condition-add');
  assert.equal(focused.at(-1), 'trigger-condition-path-0', 'only its owner knows its fields');
  type('trigger-group', 'release id'); type('trigger-condition-path', 'release.name', {}, { 'data-at': '0' }); type('trigger-condition-value', 'x', {}, { 'data-at': '0' });
  type('trigger-channel', 'C_OPEN'); await click('trigger-form-save');
  assert.match(html(), /Write a field with dots, such as issue\.id\./);
});

test('what can only happen once about a thing says nothing of threads, and the rest can be told not to share one', async () => {
  const comments = { ...TRIGGER, filter: { types: ['issue_comment.created'], conditions: [] }, groupBy: 'issue.id' };
  const { click, type, calls, html, answers, it, make, happens } = await tab([comments]);
  const together = /id="trigger-together"([^>]*)>/;
  await make();
  await click('trigger-more');
  assert.doesNotMatch(html(), together, 'an issue is opened once');
  await happens('commented');
  assert.match(together.exec(html())![1]!, / checked/);
  assert.match(html(), /Handle what comes about the same conversation together, in one Slack thread/);
  await happens(null);
  assert.doesNotMatch(html(), together);
  assert.match(html(), /id="trigger-group"/, 'everything can share one too');
  await click('trigger-form-cancel');
  await click('trigger-edit', open());
  await click('trigger-more');
  type('trigger-together', 'on', { checked: false });
  assert.equal(it.dirty('agent_a'), true);
  answers.push({ trigger: comments }); await click('trigger-form-save');
  assert.equal(calls.at(-1)!.body.groupBy, null);
  // One that opened without a shared thread keeps the choice in sight once it is made.
  const once = await tab();
  await once.click('trigger-edit', open());
  assert.doesNotMatch(together.exec(once.html())![1]!, / checked/);
  once.type('trigger-together', 'on', { checked: true });
  once.type('trigger-channel', 'C_TWO');
  assert.match(together.exec(once.html())![1]!, / checked/);
});

test('choosing something else keeps the rules it has too, loses none for good, and to name an event starts from the last', async () => {
  const merged = { ...TRIGGER, groupBy: 'repository.name', filter: { types: ['pull_request.closed'], conditions: [{ path: 'pull_request.merged', op: 'is', value: 'true' },
    { path: 'repository.name', op: 'is', value: 'shop' }, { path: 'pull_request.base.ref', op: 'is', value: 'main' }, { path: 'pull_request.milestone.title', op: 'exists' }] } };
  const { click, calls, html, answers, it, happens } = await tab([merged]);
  const saved = async () => { answers.push({ trigger: merged }); await click('trigger-form-save'); const { filter, groupBy } = calls.at(-1)!.body; await click('trigger-edit', open()); return { filter, groupBy }; };
  await click('trigger-edit', open());
  await happens('issue_opened');
  await happens('pull_merged');
  assert.equal(it.dirty('agent_a'), false, 'there and back changes nothing');
  await happens('issue_opened');
  assert.deepEqual(await saved(), { groupBy: 'issue.id', filter: { types: ['issues.opened'], conditions: [{ path: 'repository.name', op: 'is', value: 'shop' }, { path: 'pull_request.milestone.title', op: 'exists' }] } },
    'the repository is one that an issue has too, and what they wrote themselves is theirs to take out');
  await click('trigger-back'); await click('trigger-naming');
  assert.match(html(), /id="trigger-types" value="pull_request\.closed"/);
  await click('trigger-named');
  assert.deepEqual(await saved(), { groupBy: 'repository.name', filter: merged.filter }, 'what the words stood for is written out, the merge included');
});

test('a Channel that went meanwhile is not chosen, not shown as another and not sent', async () => {
  const { click, type, calls, html, focused, channels, make, happens } = await tab([], { preview: true });
  await make(); type('trigger-channel', 'C_TWO');
  channels.splice(1);
  await happens('commented');
  assert.match(html(), /<option value="" selected>Choose a Channel</);
  for (const action of ['trigger-try', 'trigger-form-save']) {
    await click(action);
    assert.equal(focused.at(-1), 'trigger-channel');
    assert.match(html(), /Choose the Channel it posts in\./);
  }
  channels.splice(0);
  await click('trigger-form-save');
  assert.match(html(), /Add this Agent to a Channel first\.<\/p>/);
  assert.equal(focused.at(-1), 'trigger-form-save', 'which is there');
  assert.deepEqual(calls, []);
});

test('being connected is told apart from running, and an event\'s own name is never markup', async () => {
  const says = async (over: object) => { const kit = await tab([{ ...TRIGGER, ...over }]); await kit.click('trigger-setup', open()); return /class="trigger-hello[^>]*role="status">([^<]*)</.exec(kit.html())![1]; };
  assert.equal(await says({}), 'GitHub is connected. From now on, Scout starts when a new issue is opened.');
  assert.equal(await says({ filter: { types: ['issues.opened'], conditions: [{ path: 'issue.title', op: 'is', value: 'x' }] } }), 'GitHub is connected. From now on, Scout starts when a new issue is opened and your rules hold.');
  assert.equal(await says({ status: 'paused' }), 'GitHub is connected, but this trigger is paused.');
  assert.match((await says({ status: 'needs_attention', needs: 'connection' }))!, /needs attention/);
  const named = await tab([{ ...TRIGGER, filter: { types: ['<img>.x', 'release.published'], conditions: [] } }]);
  await named.click('trigger-setup', open());
  assert.match(named.html(), /tick those for <b>&#60;img&#62;\.x<\/b>, <b>release\.published<\/b>/);
});

test('a condition is sent as it was typed, spaces and all', async () => {
  const { click, type, calls, answers } = await tab();
  answers.push({ trigger: TRIGGER });
  await click('trigger-edit', open()); await click('trigger-condition-add');
  type('trigger-condition-field', '', {}, { 'data-at': '0' });
  type('trigger-condition-path', ' issue.title ', {}, { 'data-at': '0' }); type('trigger-condition-value', ' urgent ', {}, { 'data-at': '0' });
  await click('trigger-form-save');
  assert.deepEqual(calls[0]!.body.filter.conditions, [{ path: 'issue.title', op: 'is', value: ' urgent ' }]);
});

test('each action leaves the keyboard somewhere, and what it lands on can be told apart', async () => {
  const { click, answers, html, focused, refuse } = await tab();
  await click('trigger-setup', open());
  assert.equal(focused.at(-1), 'trigger-page');
  answers.push({ trigger: TRIGGER, secret: 'new' }); await click('trigger-secret-save');
  assert.equal(focused.at(-1), 'trigger-issued');
  assert.deepEqual([...html().matchAll(/>Copy<span class="sr-only"> ([^<]+)/g)].map(([, name]) => name), ['address', 'signing secret']);
  await click('trigger-setup-done');
  answers.push({ trigger: { ...TRIGGER, version: 5, status: 'paused', actions: { ...TRIGGER.actions, pause: false, resume: true } } });
  await click('trigger-control', open({ 'data-control': 'pause' }));
  assert.equal(focused.at(-1), 'trigger-control-trigger_1');
  assert.match(html(), /id="trigger-control-trigger_1"[^>]*data-control="resume"/);
  await click('trigger-edit', open());
  assert.equal(focused.at(-1), 'trigger-page');
  assert.match(html(), /id="trigger-connection-connection_a"/, 'what it may use is shown at once');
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
    const { html, make } = await tab([TRIGGER], {}, billed);
    assert.equal(html().includes('Each run that posts a result counts as one task.'), billed);
    await make();
    assert.equal(html().includes('Each run that posts a result is one task.'), billed);
  }
});

test('where triggers are not available there is nothing to press, and every sender the server knows is offered', async () => {
  const { html } = await tab([], { available: false });
  assert.match(html(), /aren't available in this workspace yet/);
  assert.doesNotMatch(html(), /trigger-new/);
  const offered = await tab([]);
  await offered.click('trigger-new');
  assert.deepEqual([...offered.html().matchAll(/data-app="([^"]+)"/g)].map(([, sender]) => sender).sort(), [...EVENT_SCHEMES].sort());
});

const RESULT = { posts: [], parts: [], checked: [], unchecked: [], limited: [] };
async function previewer(billed = false) {
  const kit = await tab([], { preview: true }, billed);
  await kit.make();
  kit.type('trigger-channel', 'C_TWO');
  return kit;
}

test('a preview runs the form as it stands, is asked for until it ends, and shows the post as the Channel would see it', async () => {
  const { click, answers, calls, html, polled, pass, later, focused, drawn } = await previewer();
  assert.equal(button(html()), 'See an example post');
  answers.push({ check: CHECKED, preview: { token: 'tr_1', state: 'running' } });
  await click('trigger-try');
  const { path, body, method } = calls.at(-1)!;
  const suggested = 'Say what the issue is about and how urgent it looks. Stay quiet if it\'s a duplicate.';
  assert.deepEqual([method, path], ['POST', '/admin/api/agents/agent_a/triggers/preview']);
  assert.deepEqual([body.task, body.channelId, body.triggerId, body.name, body.sender, body.eventName, body.timezone],
    [suggested, 'C_TWO', null, 'New issues in GitHub', 'github', 'issues', 'Europe/Paris']);
  assert.match(html(), />Say what the issue is about[^<]*<\/textarea>/, 'what it was run with is in the box');
  assert.match(html(), /Scout is reading it/);
  assert.equal(focused.at(-1), 'trigger-try');
  answers.push({ preview: { token: 'tr_1', state: 'running' } });
  const redraws = drawn.times;
  await pass();
  assert.equal(drawn.times, redraws, 'nothing new is not drawn again');
  answers.push({ preview: { ...RESULT, token: 'tr_1', state: 'posts', posts: ['It <img src=x onerror=1> broke', 'Ask Sam'], parts: ['table', 'chart'], checked: ['Gmail'], unchecked: ['Linear'], limited: ['Tracker', 'Jira'] } });
  await pass();
  assert.deepEqual(polled, Array(2).fill('/admin/api/agents/agent_a/triggers/preview/tr_1'));
  for (const text of [/<img src="https:\/\/chickpea\.example\/scout\.png" alt="">[\s\S]*<b>Scout<\/b>/, /It &#60;img src=x onerror=1&#62; broke/, /Ask Sam/, /This is what #two would see\. Nothing was posted\./,
    /It would come with a table and a chart\./, /It would also make a change in Gmail\. Here that was only checked\./, /It would try a change in Linear that didn't pass its check here\./,
    /couldn't use all of Tracker and Jira\. The real one may differ\./]) assert.match(html(), text);
  assert.doesNotMatch(html(), /<img src=x/);
  assert.doesNotMatch(html(), /would go in its thread/, 'an issue is opened once');
  assert.equal(later.length, 0, 'and it is asked for no more');
});

test('a preview goes once the form says something else, and nobody asks for it after that', async () => {
  type Kit = Awaited<ReturnType<typeof previewer>>;
  for (const change of [
    (kit: Kit) => kit.type('trigger-task', 'Something else.'), (kit: Kit) => kit.type('trigger-connection', 'connection_a', { value: 'connection_a', checked: true }),
    (kit: Kit) => kit.type('trigger-channel', 'C_OPEN'), (kit: Kit) => kit.happens('commented'), (kit: Kit) => kit.click('trigger-own-open'),
  ]) {
    const kit = await previewer();
    kit.answers.push({ check: CHECKED, preview: { token: 'tr_1', state: 'running' } });
    await kit.click('trigger-try');
    const redraws = kit.drawn.times;
    await change(kit);
    assert.ok(kit.drawn.times > redraws, 'the page is drawn without it');
    assert.doesNotMatch(kit.html(), /is reading it/);
    await kit.pass();
    assert.deepEqual(kit.polled, []);
  }
});

test('a preview that a rule ended does not come back when the rule goes', async () => {
  const kit = await previewer();
  kit.answers.push({ check: CHECKED, preview: { token: 'tr_1', state: 'running' } });
  await kit.click('trigger-try');
  await kit.click('trigger-condition-add'); await kit.pass();
  await kit.click('trigger-condition-remove', { 'data-at': '0' });
  assert.doesNotMatch(kit.html(), /is reading it/);
  assert.equal(button(kit.html()), 'See an example post');
});

test('a preview tells what stopped it, keeps asking through a lost answer, and stays quiet when the Agent would', async () => {
  const { click, type, answers, html, pass, refuse, later, happens } = await previewer();
  refuse('Choose an open Channel that you and this Agent are both in.');
  await click('trigger-try');
  assert.match(html(), /Choose an open Channel/);
  answers.push({ check: { ...CHECKED, starts: false, type: { name: 'issues.opened', wanted: false } } });
  await click('trigger-try');
  assert.match(html(), /Scout would ignore this one/);
  assert.equal(later.length, 0);
  answers.push({ check: CHECKED, preview: { token: 'tr_2', state: 'running' } });
  await click('trigger-try');
  refuse(); await pass();
  assert.match(html(), /Scout is reading it/, 'one lost answer is no end');
  answers.push({ preview: { token: 'tr_2', state: 'failed', message: 'This workspace is out of <usage>.' } });
  await pass();
  assert.match(html(), /This workspace is out of &#60;usage&#62;\./);
  await happens('commented');
  answers.push({ check: CHECKED, preview: { ...RESULT, token: 'tr_3', state: 'nothing' } });
  await click('trigger-try');
  assert.match(html(), /Scout would stay quiet about this one\.<\/p><p class="hint">Nothing was posted\.</);
  answers.push({ check: CHECKED, preview: { ...RESULT, token: 'tr_4', state: 'posts', posts: ['Hi'] } });
  await click('trigger-try');
  assert.match(html(), /A later one about the same conversation would go in its thread, and say only what is new\./);
  answers.push({ check: { ...CHECKED, grouped: false }, preview: { ...RESULT, token: 'tr_6', state: 'posts', posts: ['Hi'] } });
  await click('trigger-try');
  assert.match(html(), /It has nothing in issue\.id, so it would be handled on its own\./);
  answers.push({ check: CHECKED, preview: { token: 'tr_5', state: 'running' } }, Object.assign(new Error('not_found'), { status: 404 }));
  await click('trigger-try'); await pass();
  assert.match(html(), /This preview is gone\. Try again\./);
  answers.push({ check: CHECKED, preview: { token: 'tr_7', state: 'running' } }); await click('trigger-try');
  for (let lost = 0; lost < 10; lost += 1) { refuse(); await pass(); }
  assert.match(html(), /Chickpea stopped answering\. Try again in a minute\./);
  assert.equal(later.length, 0, 'and it is not asked for ever');
  answers.push({ check: CHECKED, preview: { token: 'tr_8', state: 'running' } }); await click('trigger-try');
  type('trigger-task', 'Now this.'); type('trigger-task', 'Tell us if the comment changes anything. Stay quiet if it doesn\'t.');
  assert.doesNotMatch(html(), /is reading it/, 'the old words typed again do not bring back an answer that nobody waits for');
});

test('what trying costs is said only where a plan is sold and there is something to run', async () => {
  assert.match((await previewer(true)).html(), /Counts like a chat: one task if Scout uses its tools\./);
  assert.doesNotMatch((await previewer()).html(), /[Cc]ounts like a chat/);
  const checks = await tab([], {}, true);
  await checks.make(); await checks.click('trigger-condition-add');
  assert.doesNotMatch(checks.html(), /[Cc]ounts like a chat/);
});

test('an app that sends only ids is given the connection to read the rest, in sight, and no other app keeps it', async () => {
  const account = (id: string, service: string, personal = false) => ({ id, label: `My ${service}`, personal, service });
  const box = (html: string, id: string) => new RegExp(`id="trigger-connection-${id}"[^>]*?( checked)?>`).exec(html);
  const kit = await tab([], { connections: [account('c_attio', 'attio', true), account('c_other', 'linear')] });
  await kit.make('attio', 'note_created');
  assert.match(kit.html(), /Let Scout use My attio \(yours\)<[\s\S]*Attio sends only IDs, so Scout has to look up the rest there\. It acts as you\./);
  assert.ok(box(kit.html(), 'c_attio')?.[1], 'the only one there is');
  assert.equal(box(kit.html(), 'c_other'), null, 'and the rest stay among the options');
  assert.match(kit.html(), />More options</);
  assert.equal(kit.it.dirty('agent_a'), false, 'nothing of theirs is lost yet');
  kit.type('trigger-channel', 'C_OPEN');
  kit.answers.push({ trigger: { ...TRIGGER, sender: 'attio', needs: 'secret' } });
  await kit.click('trigger-form-save');
  assert.deepEqual(kit.calls.at(-1)!.body.connectionAccountIds, ['c_attio']);

  const moved = await tab([], { connections: [account('c_attio', 'attio'), account('c_other', 'linear')] });
  await moved.make('attio', 'note_created');
  moved.type('trigger-connection', 'c_attio', { checked: false });
  assert.match(moved.html(), />More options</, 'what is asked beside the task opens no options');
  assert.equal(box(moved.html(), 'c_attio')?.[1], undefined);
  moved.type('trigger-connection', 'c_attio', { checked: true });
  await moved.click('trigger-step', { 'data-step': 'app' }); await moved.click('trigger-app', { 'data-app': 'github' });
  await moved.happens('issue_opened'); moved.type('trigger-channel', 'C_OPEN');
  moved.answers.push({ trigger: TRIGGER, secret: 's' });
  await moved.click('trigger-form-save');
  assert.deepEqual(moved.calls.at(-1)!.body.connectionAccountIds, [], 'another app\'s trigger does not quietly keep it');

  const none = await tab([], { connections: [account('c_other', 'linear')] });
  await none.make('granola', 'note_ready');
  none.type('trigger-channel', 'C_OPEN');
  assert.match(none.html(), /Granola sends only IDs[^<]*Add Granola to this Agent's Connections first\./);
  await none.click('trigger-form-save');
  assert.deepEqual([none.calls, none.focused.at(-1)], [[], 'trigger-task'], 'its own task cannot be done, so it is not saved');
  assert.match(none.html(), /role="alert">Add Granola to this Agent's Connections first, or give Scout a task that needs only an ID\./);
  none.type('trigger-task', 'Say that a meeting has ended.');
  none.answers.push({ trigger: { ...TRIGGER, sender: 'granola', needs: 'secret' } });
  await none.click('trigger-form-save');
  assert.deepEqual(none.calls.at(-1)!.body.connectionAccountIds, [], 'one in their own words may need no more');
  const two = await tab([], { connections: [account('c_one', 'attio'), account('c_two', 'attio', true)] });
  await two.make('attio', 'note_created');
  two.type('trigger-channel', 'C_OPEN');
  assert.deepEqual(['c_one', 'c_two'].map((id) => box(two.html(), id)?.[1]), [undefined, undefined], 'which of two is theirs to say');
  await two.click('trigger-form-save');
  assert.deepEqual([two.calls, two.focused.at(-1)], [[], 'trigger-connection-c_one']);
  assert.match(two.html(), /role="alert">Choose the connection that Scout looks things up through\./);
  two.type('trigger-connection', 'c_two', { checked: true });
  two.answers.push({ trigger: { ...TRIGGER, sender: 'attio', needs: 'secret' } });
  await two.click('trigger-form-save');
  assert.deepEqual(two.calls.at(-1)!.body.connectionAccountIds, ['c_two']);
});

test('a trigger that reads through a connection is edited as it was saved', async () => {
  const connections = [{ id: 'c_attio', label: 'Attio', personal: false, service: 'attio' }];
  for (const connectionAccountIds of [[], ['c_attio']]) {
    const { click, html, it } = await tab([{ ...TRIGGER, sender: 'attio', filter: { types: ['note.created'], conditions: [] }, groupBy: 'parent_record_id', connectionAccountIds }], { connections });
    await click('trigger-edit', { 'data-trigger-id': 'trigger_1' });
    assert.equal(it.dirty('agent_a'), false);
    assert.equal(/id="trigger-connection-c_attio"[^>]* checked/.test(html()), connectionAccountIds.length === 1);
  }
});

test('PostHog\'s events are chosen there, and a page says how to have a first message where the app can send one', async () => {
  const { html, make, click, answers, type } = await tab([]);
  await click('trigger-new'); await click('trigger-app', { 'data-app': 'posthog' });
  assert.doesNotMatch(html(), /trigger-naming|Event names/);
  await click('trigger-form-cancel');
  for (const [app, happening, says] of [['pagerduty', 'triggered', 'press Send Test Event'], ['posthog', 'product_event', 'press Test function there'], ['jira', 'issue_created', 'the first time something happens there'], ['github', 'issue_opened', 'first message\u2026<']] as const) {
    await make(app, happening); type('trigger-channel', 'C_OPEN');
    answers.push({ trigger: { ...TRIGGER, sender: app, connected: false }, secret: 's' });
    await click('trigger-form-save');
    assert.ok(html().includes(says), app);
    // PagerDuty's test says that it is one, and starts nothing.
    assert.equal(html().includes('Scout can\'t tell it from a real one, and may post about it in #triage.'), app === 'posthog', app);
    await click('trigger-setup-done');
  }
});

test('a PostHog trigger that takes events by name can be changed to take all that PostHog sends', async () => {
  const { click, type, html, calls, answers } = await tab([{ ...TRIGGER, sender: 'posthog', filter: { types: ['custom'], conditions: [] } }]);
  await click('trigger-edit', { 'data-trigger-id': 'trigger_1' }); await click('trigger-back');
  type('trigger-types', ''); await click('trigger-named');
  assert.match(html(), /When <b>a product event you choose there happens<\/b>/);
  answers.push({ trigger: TRIGGER }); await click('trigger-form-save');
  assert.deepEqual(calls.at(-1)!.body.filter, { types: [], conditions: [] });
});

test('someone who unsubscribes is noticed whether a message led them to it or not', async () => {
  const { senders } = await tab([]);
  const { types, conditions } = senders.customer_io!.happens.find(({ id }) => id === 'unsubscribed')!;
  const filter = v.parse(eventFilterSchema, { types, conditions });
  const takes = (object_type: string, metric: string) => {
    const read = readSampleEvent('customer_io', undefined, JSON.stringify({ event_id: 'e', object_type, metric, data: {} }));
    assert.ok(read.kind === 'event');
    return matchesEventFilter(filter, read.type, read.payload);
  };
  assert.deepEqual(['customer', 'email', 'sms', 'in_app'].map((object) => takes(object, 'unsubscribed')), [true, true, true, true]);
  assert.deepEqual([takes('customer', 'subscribed'), takes('email', 'bounced')], [false, false]);
});

test('Notion\'s token is taken there and back: one that it refuses is thrown away, and the next is shown', async () => {
  const { senders, make, type, answers, click, html, pass, calls, polled, later, focused, refuse, settle } = await tab([], { connections: [{ id: 'connection_n', label: 'Notion', personal: true, service: 'notion' }] });
  await make('notion', 'page_created');
  type('trigger-channel', 'C_OPEN');
  const waiting = { ...TRIGGER, sender: 'notion', status: 'needs_attention', needs: 'secret', secretVersion: null, connected: false, filter: { types: ['page.created'], conditions: [] } };
  answers.push({ trigger: waiting });
  await click('trigger-form-save');
  assert.deepEqual(calls.at(-1)!.body.connectionAccountIds, ['connection_n'], 'it sends only IDs');
  const shown = () => /id="trigger-offer"[^>]*value="([^"]*)"/.exec(html())?.[1];
  const button = () => /<button[^>]*id="trigger-secret-save"[^>]*>/.exec(html())?.[0];
  assert.match(html(), /Waiting for Notion's token\u2026/);
  assert.equal(shown(), undefined);
  assert.match(button()!, / disabled/, 'nothing to say yes to yet');
  const before = calls.length;
  await click('trigger-secret-save');
  assert.equal(calls.length, before);

  answers.push({ connected: false, offer: null }, { connected: false, offer: 'secret_first' });
  await pass(); assert.equal(shown(), undefined);
  await pass(); assert.equal(shown(), 'secret_first');
  assert.match(html(), /then <b>Resend token<\/b> there[\s\S]*Notion can't start Scout until it has verified this\./);
  assert.doesNotMatch(button()!, / disabled/);
  answers.push({ refused: true });
  const [stale] = later.splice(0);
  await click('trigger-offer-refuse');
  assert.deepEqual([calls.at(-1)!.path, calls.at(-1)!.body], ['/admin/api/agents/agent_a/triggers/trigger_1/offer', { offer: 'secret_first' }]);
  assert.equal(shown(), undefined);
  assert.equal(focused.at(-1), 'trigger-page');
  assert.match(html(), /Waiting for Notion's token/);
  const looked = polled.length;
  stale!(); await settle();
  assert.equal(polled.length, looked, 'what was asked before says nothing of what is there now');
  answers.push({ connected: false, offer: 'secret_"><b>second' });
  await pass();
  assert.equal(shown(), 'secret_&#34;&#62;&#60;b&#62;second');
  assert.doesNotMatch(html(), /<b>second/);
  refuse('Slack did not answer.');
  await click('trigger-offer-refuse');
  assert.match(html(), /Slack did not answer\./);
  assert.equal(shown(), 'secret_&#34;&#62;&#60;b&#62;second', 'one that could not be thrown away stays');

  answers.push({ trigger: { ...waiting, status: 'active', needs: null, secretVersion: 'cs_1' } });
  await click('trigger-secret-save');
  assert.deepEqual(calls.at(-1)!.body, { expectedSecretVersion: null, secret: 'secret_"><b>second' }, 'the very one that was shown');
  assert.match(html(), /Notion has verified this trigger's address\.[\s\S]*Waiting for Notion's first message/);
  assert.doesNotMatch(html(), /<ol class="trigger-steps">/, 'the steps are of no more use');
  assert.equal(shown(), undefined);
  assert.equal(button(), undefined);
  const asked = polled.length;
  answers.push({ connected: true });
  for (let i = 0; i < 3 && later.length; i += 1) await pass();
  assert.ok(polled.length > asked);
  assert.match(html(), /Notion is connected\. From now on, Scout starts when a page is created\./);
  assert.ok(!/comment/.test(JSON.stringify(senders.notion!.happens)), 'its connection cannot read comments');
});

test('Notion\'s step about events fits what was chosen: one by its name there, several by theirs, or all of them', async () => {
  const step = async (types: string[]) => {
    const { html, click } = await tab([{ ...TRIGGER, sender: 'notion', needs: 'secret', secretVersion: null, connected: false, filter: { types, conditions: [] } }]);
    await click('trigger-setup', { 'data-trigger-id': 'trigger_1' });
    return [...html().matchAll(/<li><p>([\s\S]*?)<\/p>/g)][2]![1]!.split('. ')[0];
  };
  assert.equal(await step(['page.created']), 'Leave <b>Page created</b> ticked, and press <b>Create subscription</b>');
  assert.equal(await step(['page.*', 'view.created']), 'Leave the events that match <b>page.*</b>, <b>view.created</b> ticked, and press <b>Create subscription</b>');
  assert.equal(await step([]), 'Tick every event, and press <b>Create subscription</b>.');
});

test('a trigger that Notion has not verified says so in the list, and picks up where it was left', async () => {
  const waiting = { ...TRIGGER, sender: 'notion', status: 'needs_attention', needs: 'secret', secretVersion: null, connected: false, filter: { types: ['page.created'], conditions: [] } };
  const { html, click, answers, pass } = await tab([waiting]);
  assert.match(html(), /It takes no events until Notion has verified it\. Open Set up\./);
  answers.push({ connected: false, offer: 'secret_kept' });
  await click('trigger-setup', { 'data-trigger-id': 'trigger_1' });
  await pass();
  assert.match(html(), /value="secret_kept"/);
});

test('a page that shows Notion\'s token learns what another page did with it, and can look again', async () => {
  const waiting = { ...TRIGGER, sender: 'notion', status: 'needs_attention', needs: 'secret', secretVersion: null, connected: false, filter: { types: ['page.created'], conditions: [] } };
  const verified = { ...waiting, status: 'active', needs: null, secretVersion: 'cs_1' };
  const hello = (html: string) => /class="trigger-hello[^>]*>([^<]*)</.exec(html)?.[1];
  const open = async () => {
    const kit = await tab([waiting]);
    kit.answers.push({ connected: false, offer: 'secret_kept' });
    await kit.click('trigger-setup', { 'data-trigger-id': 'trigger_1' });
    await kit.pass();
    assert.match(kit.html(), /value="secret_kept"/);
    return kit;
  };
  const other = await open();
  other.answers.push(new Error('no answer'));
  await other.pass();
  assert.match(other.html(), /value="secret_kept"/, 'an answer that did not come says nothing');
  other.server.triggers = [verified];
  other.answers.push({ connected: false });
  await other.pass(); await other.settle();
  assert.match(other.html(), /Notion has verified this trigger's address/);
  assert.doesNotMatch(other.html(), /secret_kept|trigger-secret-save/);
  other.answers.push({ connected: true });
  await other.pass();
  assert.match(hello(other.html())!, /^Notion is connected\./);

  const late = await open();
  late.server.triggers = [verified];
  late.refuse('This address is verified already.', 'already_verified');
  await late.click('trigger-secret-save'); await late.settle();
  assert.match(late.html(), /Notion has verified this trigger's address/);
  assert.doesNotMatch(late.html(), /secret_kept|verified already/);

  const old = await open();
  old.refuse('This page showed an old token.', 'offer_changed');
  await old.click('trigger-secret-save');
  assert.match(old.html(), /This page showed an old token\./);
  assert.doesNotMatch(old.html(), /secret_kept/);
  old.answers.push({ connected: false, offer: 'secret_now' });
  await old.pass();
  assert.match(old.html(), /value="secret_now"/);

  // Somebody with the same trigger open said there that Notion refused it.
  const elsewhere = await open();
  elsewhere.answers.push({ connected: false, offer: null });
  await elsewhere.pass();
  assert.doesNotMatch(elsewhere.html(), /secret_kept/);
  assert.match(hello(elsewhere.html())!, /^Waiting for Notion's token/);
  for (let i = 0; i < 205; i += 1) { elsewhere.answers.push({ connected: false, offer: null }); await elsewhere.pass(); }
  assert.match(hello(elsewhere.html())!, /this page has stopped looking\.$/);
  elsewhere.answers.length = 0;
  await elsewhere.click('trigger-watch');
  elsewhere.answers.push({ connected: false, offer: 'secret_late' });
  await elsewhere.pass();
  assert.match(elsewhere.html(), /value="secret_late"/);
});

test('an app that cannot sign is given a password in the form it takes, and its owner is told what that means', async () => {
  const connect = async (sender: string, filter: object, secret = 'pass-1234') => {
    const kit = await tab([]);
    await kit.make(sender, kit.senders[sender]!.happens[0]!.id);
    kit.type('trigger-channel', 'C_OPEN');
    kit.answers.push({ trigger: { ...TRIGGER, sender, filter, connected: false, address: 'https://chickpea.example/webhooks/i/inst_1/trigger_1.mark' }, secret });
    await kit.click('trigger-form-save');
    return kit;
  };
  const value = (html: string, id: string) => new RegExp(`id="${id}"[^>]*value="([^"]*)"`).exec(html)?.[1]?.replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)));
  const datadog = await connect('datadog', { types: ['monitor.triggered'], conditions: [] });
  assert.deepEqual(JSON.parse(value(datadog.html(), 'trigger-issued')!), { 'X-Chickpea-Secret': 'pass-1234' }, 'as Datadog takes a header');
  assert.match(datadog.html(), /aria-label="Password"[\s\S]*Datadog doesn't sign what it sends, so whoever has this can start Scout too\./);
  const body = JSON.parse(value(datadog.html(), 'trigger-payload')!) as Record<string, string>;
  assert.equal(body.transition, '$ALERT_TRANSITION');
  const example = datadog.senders.datadog!.happens[0]!.sample.event;
  assert.deepEqual(Object.keys(body).sort(), Object.keys(example).sort(), 'the example has what the body asks for, and no more');

  const amplitude = await connect('amplitude', { types: [], conditions: [] });
  assert.equal(value(amplitude.html(), 'trigger-issued'), 'pass-1234');

  const salesforce = await connect('salesforce', { types: ['lead.created'], conditions: [] });
  assert.deepEqual([value(salesforce.html(), 'trigger-origin'), value(salesforce.html(), 'trigger-path'), value(salesforce.html(), 'trigger-address')],
    ['https://chickpea.example', '/webhooks/i/inst_1/trigger_1.mark', undefined]);
  assert.equal(JSON.parse(value(salesforce.html(), 'trigger-payload')!).type, 'lead.created');
  const named = await connect('salesforce', { types: ['order.*', 'order.shipped'], conditions: [] });
  assert.equal(JSON.parse(value(named.html(), 'trigger-payload')!).type, 'order.shipped', 'a sample that starts the trigger it is for');
  for (const types of [['order.*'], ['opportunity.won'], ['a.b.*', 'c.*'], []]) {
    const kit = await connect('salesforce', { types, conditions: [] });
    const read = readSampleEvent('salesforce', undefined, value(kit.html(), 'trigger-payload')!);
    assert.ok(read.kind === 'event' && matchesEventFilter({ types, conditions: [] }, read.type, read.payload), types.join());
  }

  const hubspot = await connect('hubspot', { types: ['form.submitted'], conditions: [] });
  assert.deepEqual([value(hubspot.html(), 'trigger-issued'), value(hubspot.html(), 'trigger-event')], ['pass-1234', 'form.submitted']);
  assert.match(hubspot.html(), /contacts who fill in your form, with that form ticked for <b>re-enrollment<\/b>[\s\S]*their <b>name<\/b>, <b>email<\/b>/);
  const events = [];
  for (const types of [['deal.*'], ['deal.lost', 'deal.won'], []]) events.push(value((await connect('hubspot', { types, conditions: [] })).html(), 'trigger-event'));
  assert.deepEqual(events, ['deal.created', 'deal.lost', 'deal.won'], 'a name that starts the trigger it is for');

  const github = await connect('github', { types: ['issues.opened'], conditions: [] });
  assert.doesNotMatch(github.html(), /doesn't sign|aria-label="Password"/);
});
