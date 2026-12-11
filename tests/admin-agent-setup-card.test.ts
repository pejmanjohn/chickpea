import assert from 'node:assert/strict';
import { test } from 'node:test';
import vm from 'node:vm';

import { CONNECTION_CATALOG_PRESETS } from '../src/config/presets.ts';
import type { AgentPendingSetupView } from '../src/management/agent-pending-setup.ts';
import { renderAdminPageWithInlineAssets as renderAdminPage } from './helpers/admin-ui.ts';

/**
 * The card on an Agent's page for the setup a recipe left waiting on it
 * (docs/design/agent-recipes.md, "The Agent page landing"), run in a VM
 * against a fake of the Admin routes it reads and presses.
 */

interface FakeResponse {
  ok: boolean;
  status: number;
  text(): Promise<string>;
}

interface Request {
  path: string;
  method: string;
  body: unknown;
}

type Listener = (event: Record<string, unknown>) => void;
type Handler = (path: string, method: string, body: unknown) => FakeResponse | Promise<FakeResponse | undefined> | undefined;

const TEAM = 'TRECIPE';
const AGENT_ID = 'agent_scout';
const CHANNEL_ID = 'C0MARKETING';

const respond = (body: unknown, status = 200): FakeResponse => ({
  ok: status >= 200 && status < 300,
  status,
  async text() { return JSON.stringify(body); },
});

function scout(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: AGENT_ID,
    revision: 3,
    name: 'Scout',
    description: 'Weekly numbers for the team',
    instructions: 'Report the numbers.',
    enabled: true,
    lifecycle: 'active',
    creatorMembershipId: 'membership_creator',
    canEdit: true,
    // Only the creator may change this; the projection says so for the creator alone.
    canChangeUnplacedDmAccess: true,
    unplacedDmAccess: 'creator_only',
    modelPolicy: { source: 'workspace_default', effectiveModel: 'local-stub/model', effectiveModelName: 'Model' },
    slackPresence: { requestedHandle: 'scout', normalizedHandle: 'scout', desiredState: 'active', health: 'healthy' },
    skills: [],
    mcpServers: [],
    apiConnections: [],
    repositories: [],
    ...overrides,
  };
}

function waiting(overrides: Partial<AgentPendingSetupView> = {}): AgentPendingSetupView {
  return {
    agentRevision: 3,
    channel: { id: CHANNEL_ID, label: 'marketing', agentAnswers: false, creatorMayPost: true },
    services: [
      { service: 'linear', required: true, state: 'not_connected' },
      { service: 'zendesk', required: false, state: 'not_connected' },
    ],
    schedules: [
      {
        key: 'weekly', name: 'Weekly report', task: 'Post the weekly report.', cron: '30 8 * * 1', timezone: 'America/Los_Angeles',
        post: 'always', needs: [{ service: 'linear', state: 'not_connected' }],
      },
      {
        key: 'changes', name: 'Change watch', task: 'Post when totals change.', cron: '0 9 * * *', timezone: 'UTC',
        post: 'when_changed', needs: [],
      },
    ],
    starting: false,
    ...overrides,
  };
}

/**
 * The managed connectors as the server lists them: every one, ready where the
 * host runs them (Chickpea Cloud), and waiting on a Composio project where a
 * self-hosted deployment has not set one up.
 */
function managedCatalog(ready: boolean): Array<Record<string, unknown>> {
  const access = ready
    ? { status: 'ready', missingConfiguration: [] }
    : { status: 'missing_configuration', missingConfiguration: ['project_key_missing'] };
  return CONNECTION_CATALOG_PRESETS.flatMap((preset) => 'managedToolkit' in preset ? [{
    id: preset.id,
    toolkit: preset.managedToolkit,
    providerId: 'composio',
    label: preset.name,
    description: preset.description,
    securityDescription: `${preset.name} sign-in opens in a new tab.`,
    capabilities: [],
    access: { read: access, write: access },
  }] : []);
}

async function flush(): Promise<void> {
  for (let index = 0; index < 20; index += 1) await new Promise<void>((resolve) => setImmediate(resolve));
}

function target(attributes: Record<string, string>, value?: string) {
  return {
    value,
    closest(selector: string) { return selector === '[data-action]' && attributes['data-action'] ? this : null; },
    getAttribute(name: string) { return attributes[name] ?? null; },
  };
}

/** What a person reads: the markup without tags and attributes, with entities a reader sees as characters. */
function visibleText(html: string): string {
  return html.replace(/<[^>]*>/g, ' ').replace(/&#39;|&rsquo;/g, '’').replace(/&hellip;/g, '…').replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ');
}

function cardOf(html: string): string {
  return html.match(/<section class="agent-setup-card"[\s\S]*?<\/section>/)?.[0] ?? '';
}

async function harness(options: {
  agent?: Record<string, unknown>;
  setup?: AgentPendingSetupView | null | { status: number; error: string };
  handle?: Handler;
  /** Whether the managed connectors are ready, as the Agent connections answer says. */
  managed?: boolean;
  slack?: Record<string, unknown>;
  path?: string;
  page?: Parameters<typeof renderAdminPage>[0];
} = {}) {
  let agent = options.agent ?? scout();
  let setup = options.setup === undefined ? waiting() : options.setup;
  let html = '';
  const app = { className: '', get innerHTML() { return html; }, set innerHTML(value: string) { html = value; }, removeAttribute() {} };
  const listeners: Record<string, Listener> = {};
  const windowListeners: Record<string, Listener> = {};
  const requests: Request[] = [];
  const location = {
    pathname: options.path ?? `/admin/agents/${AGENT_ID}`,
    search: '',
    assign() {},
  };
  const document = {
    getElementById(id: string) { return id === 'app' ? app : null; },
    get activeElement() { return null; },
    visibilityState: 'visible',
    body: { tagName: 'BODY' },
    querySelector(selector: string) {
      if (selector === '.main-inner') return { set innerHTML(value: string) { throw new Error(`Admin failed to load: ${value}`); } };
      return null;
    },
    querySelectorAll() { return []; },
    addEventListener(type: string, listener: Listener) { if (!listeners[type]) listeners[type] = listener; },
  };
  const slack = options.slack ?? { connected: true, teamId: TEAM, teamName: 'Fernwood', appId: 'ACHICKPEA', health: 'healthy' };
  const fetch = async (path: string, init?: { method?: string; body?: string }): Promise<FakeResponse> => {
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(init.body) : undefined;
    requests.push({ path, method, body });
    const handled = await options.handle?.(path, method, body);
    if (handled) return handled;
    if (path === '/admin/api/slack-connection') return respond(slack);
    if (path === '/admin/api/agents') return respond({ agents: [agent], workspaceId: TEAM });
    if (path === `/admin/api/agents/${AGENT_ID}` && method === 'GET') return respond({ agent });
    if (path === `/admin/api/agents/${AGENT_ID}/pending-setup` && method === 'GET') {
      if (setup && 'error' in setup) return respond({ error: setup.error }, setup.status);
      return respond({ pendingSetup: setup });
    }
    if (path.startsWith(`/admin/api/agents/${AGENT_ID}/connections?`)) {
      return respond({ attached: [], managedConnectors: { composio: options.managed !== false, catalog: managedCatalog(options.managed !== false) } });
    }
    if (path === '/admin/api/channels') return respond({ channels: [] });
    if (path.startsWith('/admin/api/slack-channels')) {
      return respond({ teamId: TEAM, channels: [{ id: CHANNEL_ID, name: 'marketing' }, { id: 'C0GROWTH', name: 'growth' }] });
    }
    if (path === '/admin/api/models' || path === '/admin/api/providers') return respond({ providers: [] });
    return respond({ error: 'not_found' }, 404);
  };
  const script = renderAdminPage(options.page ?? {}).match(/<script>([\s\S]*?)<\/script>/)?.[1];
  assert.ok(script);
  vm.runInNewContext(script, {
    console, Date, document, fetch, JSON, location, URL, URLSearchParams, setTimeout, clearTimeout, setInterval, clearInterval,
    history: {
      pushState(_state: unknown, _title: string, path: string) { location.pathname = new URL(path, 'https://chickpea.example').pathname; },
      replaceState(_state: unknown, _title: string, path: string) { location.pathname = new URL(path, 'https://chickpea.example').pathname; },
    },
    navigator: {},
    window: {
      addEventListener(type: string, listener: Listener) { if (!windowListeners[type]) windowListeners[type] = listener; },
      setTimeout,
      clearTimeout,
      localStorage: { getItem() { return null; }, setItem() {}, removeItem() {} },
      sessionStorage: { getItem() { return null; }, setItem() {}, removeItem() {} },
    },
  }, { filename: 'admin-agent-setup-card-inline.js' });
  await flush();
  return {
    html: () => html,
    card: () => cardOf(html),
    text: () => visibleText(cardOf(html)),
    pageText: () => visibleText(html),
    requests,
    setSetup(next: typeof setup) { setup = next; },
    setAgent(next: Record<string, unknown>) { agent = next; },
    async click(attributes: Record<string, string>) {
      listeners.click!({ target: target(attributes) });
      await flush();
    },
    async change(attributes: Record<string, string>, value: string) {
      listeners.change!({ target: target(attributes, value) });
      await flush();
    },
    async focus() {
      windowListeners.focus!({});
      // The page revalidates on its next timer turn.
      await new Promise<void>((resolve) => setTimeout(resolve, 5));
      await flush();
    },
  };
}

const setupReads = (requests: Request[]) => requests.filter((request) => request.path === `/admin/api/agents/${AGENT_ID}/pending-setup` && request.method === 'GET');
const posts = (requests: Request[], suffix: string) => requests.filter((request) => request.method === 'POST' && request.path === `/admin/api/agents/${AGENT_ID}${suffix}`);

test('the creator sees what is left: accounts required first, a way to talk to the Agent, and Add to #channel', async () => {
  const page = await harness();
  const card = page.card();
  assert.ok(card, 'the card shows');
  assert.ok(page.html().indexOf('agent-setup-card') < page.html().indexOf('All Agents'), 'it leads the page');
  const text = page.text();
  assert.match(text, /Finish setting up Scout/);
  assert.ok(text.indexOf('Linear') < text.indexOf('Zendesk'), 'the required account comes first');
  assert.match(text, /Linear Required Needed for Weekly report\./);
  assert.match(text, /Zendesk Optional/);
  assert.match(card, /data-action="agent-setup-connect" data-service="linear" aria-label="Connect Linear"/);
  assert.match(card, /data-action="agent-setup-connect" data-service="zendesk" aria-label="Connect Zendesk"/);
  assert.match(text, /Talk to Scout In Slack, press Message next to Scout on Chickpea’s Home tab\./);
  assert.match(card, /<a class="btn btn-soft btn-sm" href="https:\/\/slack\.com\/app_redirect\?app=ACHICKPEA&amp;team=TRECIPE" target="_blank" rel="noopener noreferrer">Open Slack<\/a>/);
  assert.match(card, /<button type="button" class="btn btn-primary btn-sm" data-action="agent-setup-start">Add to #marketing<\/button>/);
  assert.match(text, /Add to #marketing Starts 1 of its 2 schedules there\. The rest start once their accounts are connected\./);
  assert.match(text, /Weekly report Every Monday at 8:30 AM Pacific · Waits for Linear/);
  assert.match(text, /Change watch Every day at 9:00 AM UTC · Posts only when the result changes/);
  // It shows what helps finish, and nothing internal.
  assert.doesNotMatch(text, /recipe|revision|activation|membership|agent_scout|C0MARKETING|Post the weekly report/i);
  assert.doesNotMatch(text, /test drive|practice|trial/i);
});

test('the card is only for the creator, and only while setup waits', async () => {
  const cases: Array<[string, Parameters<typeof harness>[0], number]> = [
    ['an editor who is not the creator', { agent: scout({ canChangeUnplacedDmAccess: false }) }, 0],
    ['a person who may only use the Agent', { agent: scout({ canEdit: false, canChangeUnplacedDmAccess: false }) }, 0],
    ['an archived Agent', { agent: scout({ lifecycle: 'archived' }) }, 0],
    ['an Agent with nothing waiting', { setup: null }, 1],
    ['a creator the server no longer recognizes', { setup: { status: 403, error: 'forbidden' } }, 1],
    ['an Agent the server no longer has', { setup: { status: 404, error: 'not_found' } }, 1],
  ];
  for (const [name, options, reads] of cases) {
    const page = await harness(options);
    assert.equal(page.card(), '', name);
    assert.doesNotMatch(page.html(), /Finish setting up/, name);
    assert.equal(setupReads(page.requests).length, reads, `${name}: reads`);
  }
});

test('Connect opens this Agent\'s own connection form for the service', async () => {
  const page = await harness();
  await page.click({ 'data-action': 'agent-setup-connect', 'data-service': 'linear' });
  assert.equal(page.requests.filter((request) => request.path.startsWith(`/admin/api/agents/${AGENT_ID}/connections?workspaceId=`)).length >= 1, true);
  assert.match(page.html(), /class="conn-title connection-account-form-connector"[\s\S]*Linear/);
  assert.match(page.html(), /data-action="connection-account-create"/);
  assert.equal(page.requests.some((request) => request.method !== 'GET'), false, 'opening the form saves nothing');
  // The card stays above the form, and a connection made there is read again by the card.
  assert.ok(page.card());
});

test('Add to #channel adds the Agent, then starts its waiting schedules, then reads the Agent again', async () => {
  const started = waiting({
    channel: { id: CHANNEL_ID, label: 'marketing', agentAnswers: true, creatorMayPost: true },
    schedules: [waiting().schedules[0]!],
  });
  const page = await harness({
    handle: (path, method) => {
      if (method === 'POST' && path === `/admin/api/agents/${AGENT_ID}/channels`) {
        return respond({ grant: { status: 'active', channelIsPrivate: false }, agent: scout({ revision: 4 }) }, 201);
      }
      if (method === 'POST' && path === `/admin/api/agents/${AGENT_ID}/pending-setup/start`) {
        page.setSetup(started);
        page.setAgent(scout({ revision: 5 }));
        return respond({ started: ['changes'], pendingSetup: started });
      }
      return undefined;
    },
  });
  const detailReadsBefore = page.requests.filter((request) => request.path === `/admin/api/agents/${AGENT_ID}`).length;
  await page.click({ 'data-action': 'agent-setup-start' });
  assert.deepEqual(posts(page.requests, '/channels').map((request) => request.body), [{ workspaceId: TEAM, channelId: CHANNEL_ID }]);
  assert.deepEqual(posts(page.requests, '/pending-setup/start').map((request) => request.body), [{}]);
  const order = page.requests.filter((request) => request.method === 'POST').map((request) => request.path);
  assert.deepEqual(order, [`/admin/api/agents/${AGENT_ID}/channels`, `/admin/api/agents/${AGENT_ID}/pending-setup/start`]);
  assert.ok(page.requests.filter((request) => request.path === `/admin/api/agents/${AGENT_ID}`).length > detailReadsBefore, 'the Agent is read again after the start');
  assert.match(page.pageText(), /Started Change watch in #marketing\. The rest start once their accounts are connected\./);
  // What still waits needs its account, and the Agent is already there: no press is offered that would start nothing.
  assert.match(page.text(), /Start schedules in #marketing Scout is in #marketing\. Connect the accounts its schedules need, then start them here\./);
  assert.doesNotMatch(page.card(), /agent-setup-start/);
});

test('the Channel step says how many schedules a press starts, and offers Start schedules only when one can', async () => {
  const [needsAccount, free] = waiting().schedules;
  const here = { id: CHANNEL_ID, label: 'marketing', agentAnswers: true, creatorMayPost: true };
  const all = await harness({ setup: waiting({ schedules: [{ ...needsAccount!, needs: [] }, free!] }) });
  assert.match(all.text(), /Add to #marketing Starts its 2 schedules there\./);
  const one = await harness({ setup: waiting({ schedules: [free!] }) });
  assert.match(one.text(), /Add to #marketing Starts its schedule there\./);
  const none = await harness({ setup: waiting({ schedules: [needsAccount!] }) });
  assert.match(none.text(), /Add to #marketing Its schedule starts once its account is connected\./);
  assert.match(none.card(), /data-action="agent-setup-start">Add to #marketing<\/button>/, 'the Agent can still join its Channel');
  const some = await harness({ setup: waiting({ channel: here }) });
  assert.match(some.card(), /data-action="agent-setup-start">Start schedules<\/button>/);
  // Once the account is connected, the press comes back.
  const waits = await harness({ setup: waiting({ channel: here, schedules: [needsAccount!] }) });
  assert.doesNotMatch(waits.card(), /agent-setup-start/);
  waits.setSetup(waiting({ channel: here, schedules: [{ ...needsAccount!, needs: [] }] }));
  await waits.focus();
  assert.match(waits.card(), /data-action="agent-setup-start">Start schedules<\/button>/);
});

test('a read that began before a press never puts back what the press changed', async () => {
  const here = { id: CHANNEL_ID, label: 'marketing', agentAnswers: true, creatorMayPost: true };
  const before = waiting({ channel: here });
  let hold = false;
  let release: (response: FakeResponse) => void = () => {};
  const page = await harness({
    setup: before,
    handle: (path, method) => {
      if (method === 'GET' && path === `/admin/api/agents/${AGENT_ID}/pending-setup` && hold) {
        hold = false;
        return new Promise<FakeResponse>((resolve) => { release = resolve; });
      }
      if (method === 'POST' && path === `/admin/api/agents/${AGENT_ID}/pending-setup/start`) {
        page.setSetup(null);
        return respond({ started: ['weekly', 'changes'], pendingSetup: null });
      }
      return undefined;
    },
  });
  hold = true;
  await page.focus();
  await page.click({ 'data-action': 'agent-setup-start' });
  assert.equal(page.card(), '');
  release(respond({ pendingSetup: before }));
  await flush();
  assert.equal(page.card(), '', 'the older read is dropped');
});

test('Start schedules only starts when the Agent already answers in the Channel, and the card leaves when nothing is left', async () => {
  const page = await harness({
    setup: waiting({
      channel: { id: CHANNEL_ID, label: 'marketing', agentAnswers: true, creatorMayPost: true },
      services: [{ service: 'linear', required: true, state: 'connected' }],
      schedules: [{ ...waiting().schedules[0]!, needs: [] }],
    }),
    handle: (path, method) => {
      if (method === 'POST' && path === `/admin/api/agents/${AGENT_ID}/pending-setup/start`) {
        page.setSetup(null);
        return respond({ started: ['weekly'], pendingSetup: null });
      }
      return undefined;
    },
  });
  assert.match(page.text(), /Linear connected/);
  await page.click({ 'data-action': 'agent-setup-start' });
  assert.equal(posts(page.requests, '/channels').length, 0, 'it is already in the Channel');
  assert.equal(posts(page.requests, '/pending-setup/start').length, 1);
  assert.equal(page.card(), '');
  assert.match(page.pageText(), /Started Weekly report in #marketing\./);
});

test('a Channel the Agent cannot answer in yet starts nothing, and says what happens next', async () => {
  const page = await harness({
    handle: (path, method) => method === 'POST' && path === `/admin/api/agents/${AGENT_ID}/channels`
      ? respond({ grant: { status: 'pending', channelIsPrivate: true }, agent: scout() }, 201)
      : undefined,
  });
  await page.click({ 'data-action': 'agent-setup-start' });
  assert.equal(posts(page.requests, '/pending-setup/start').length, 0);
  assert.match(page.pageText(), /Invite @Chickpea to #marketing in Slack so Scout can answer there\. Then choose Start schedules\./);
});

test('another Channel, removing a waiting schedule, and dismissing each send one change', async () => {
  const page = await harness({
    handle: (path, method, body) => {
      if (method !== 'POST' || path !== `/admin/api/agents/${AGENT_ID}/pending-setup/change`) return undefined;
      const change = body as { kind: string; channelId?: string; key?: string };
      const current = waiting();
      if (change.kind === 'channel') {
        return respond({ startedBeforeChange: [], pendingSetup: { ...current, channel: { id: change.channelId!, label: 'growth', agentAnswers: false, creatorMayPost: true } } });
      }
      if (change.kind === 'remove_schedule') {
        return respond({ startedBeforeChange: [], pendingSetup: { ...current, schedules: current.schedules.filter(({ key }) => key !== change.key) } });
      }
      return respond({ startedBeforeChange: [], pendingSetup: null });
    },
  });
  await page.click({ 'data-action': 'agent-setup-choose-channel' });
  assert.match(page.card(), /<select class="input" data-role="agent-setup-channel" data-action="agent-setup-channel-option" aria-label="Channel for its schedules"><option value="C0GROWTH" selected>#growth<\/option><\/select>/);
  await page.change({ 'data-action': 'agent-setup-channel-option' }, 'C0GROWTH');
  await page.click({ 'data-action': 'agent-setup-channel-save' });
  assert.match(page.card(), /Add to #growth/);

  await page.click({ 'data-action': 'agent-setup-remove', 'data-key': 'weekly' });
  assert.match(page.text(), /Remove Weekly report\? Keep Remove/);
  assert.equal(posts(page.requests, '/pending-setup/change').length, 1, 'asking to remove sends nothing');
  await page.click({ 'data-action': 'agent-setup-remove-confirm', 'data-key': 'weekly' });
  assert.doesNotMatch(page.text(), /Weekly report/);

  await page.click({ 'data-action': 'agent-setup-dismiss' });
  assert.deepEqual(posts(page.requests, '/pending-setup/change').map((request) => request.body), [
    { kind: 'channel', channelId: 'C0GROWTH' },
    { kind: 'remove_schedule', key: 'weekly' },
    { kind: 'dismiss' },
  ]);
  assert.equal(page.card(), '');
});

test('Dismiss is offered only once no schedule waits', async () => {
  const withSchedules = await harness();
  assert.doesNotMatch(withSchedules.card(), /agent-setup-dismiss/);
  const accountsOnly = await harness({ setup: waiting({ schedules: [] }) });
  assert.match(accountsOnly.card(), /data-action="agent-setup-dismiss" aria-label="Dismiss setup for Scout">Dismiss<\/button>/);
});

test('the way to talk to the Agent follows where it answers, and is hidden when it cannot', async () => {
  const ownApp = await harness({
    agent: scout({
      slackPresence: {
        kind: 'agent_app', requestedHandle: 'scout', normalizedHandle: 'scout', desiredState: 'active', health: 'healthy',
        app: { state: 'active', app: { appId: 'ASCOUT', clientId: 'client' }, botUserId: 'USCOUT' },
      },
    }),
  });
  assert.match(ownApp.text(), /Talk to Scout Message @scout in Slack\./);
  assert.match(ownApp.card(), /href="https:\/\/slack\.com\/app_redirect\?app=ASCOUT&amp;team=TRECIPE"/);

  for (const [name, options] of [
    ['turned off', { agent: scout({ enabled: false }) }],
    ['without a model', { agent: scout({ modelPolicy: { source: 'workspace_default', effectiveModel: null } }) }],
    ['without Slack', { slack: { connected: false } }],
  ] as const) {
    const page = await harness(options);
    assert.ok(page.card(), name);
    assert.doesNotMatch(page.text(), /Talk to Scout/, name);
  }
});

test('a Channel the creator cannot post in asks for another, and offers no start', async () => {
  const page = await harness({ setup: waiting({ channel: { id: CHANNEL_ID, label: 'marketing', agentAnswers: false, creatorMayPost: false } }) });
  assert.match(page.text(), /Choose another Channel You can’t post in #marketing\./);
  assert.doesNotMatch(page.card(), /agent-setup-start/);
  assert.match(page.card(), /data-action="agent-setup-choose-channel">Choose another Channel<\/button>/);
});

test('an unresolved start says so, offers Check again and Cancel start, and holds every other press', async () => {
  const page = await harness({ setup: waiting({ starting: true }) });
  assert.match(page.text(), /Starting its schedules in #marketing\. Slack hasn’t confirmed the Channel yet\. Cancel start Check again/);
  assert.match(page.card(), /data-action="agent-setup-start" disabled>/);
  assert.match(page.card(), /data-action="agent-setup-connect" data-service="linear" aria-label="Connect Linear" disabled>/);
  assert.doesNotMatch(page.card(), /agent-setup-choose-channel|agent-setup-dismiss/);
  page.setSetup(waiting());
  await page.click({ 'data-action': 'agent-setup-refresh' });
  assert.doesNotMatch(page.text(), /Starting its schedules/);
});

test('Cancel start calls off a start Slack cannot confirm, and its schedules wait again', async () => {
  const page = await harness({
    setup: waiting({ starting: true }),
    handle: (path, method) => {
      if (method !== 'POST' || path !== `/admin/api/agents/${AGENT_ID}/pending-setup/cancel`) return undefined;
      page.setSetup(waiting());
      return respond({ pendingSetup: waiting() });
    },
  });
  await page.click({ 'data-action': 'agent-setup-cancel' });
  assert.deepEqual(posts(page.requests, '/pending-setup/cancel').map((request) => request.body), [{}]);
  assert.match(page.pageText(), /The start was cancelled\. Its schedules wait until you start them\./);
  assert.doesNotMatch(page.text(), /Starting its schedules/);
  assert.match(page.card(), /data-action="agent-setup-start">Add to #marketing<\/button>/);
});

test('a start that put schedules back to waiting says which, and why, with what to do', async () => {
  const both = waiting({
    channel: { id: CHANNEL_ID, label: 'marketing', agentAnswers: true, creatorMayPost: true },
    services: [{ service: 'linear', required: true, state: 'connected' }],
    schedules: waiting().schedules.map((schedule) => ({ ...schedule, needs: [] })),
  });
  const cases: Array<[string, Array<{ key: string; reason: string }>, RegExp]> = [
    ['capacity', [{ key: 'weekly', reason: 'capacity' }], /^Weekly report didn’t start: the limit on schedules is reached\. Pause or delete another schedule, then try again\.$/],
    ['schedule_invalid', [{ key: 'weekly', reason: 'schedule_invalid' }, { key: 'changes', reason: 'schedule_invalid' }],
      /^Weekly report and Change watch didn’t start: Chickpea can’t schedule the times they name\. Remove them, then ask Scout in Slack to schedule them again\.$/],
    ['connection_unavailable', [{ key: 'weekly', reason: 'connection_unavailable' }], /^Weekly report didn’t start: an account it needs isn’t ready\. Reconnect it, then try again\.$/],
    ['channel_unavailable', [{ key: 'weekly', reason: 'channel_unavailable' }], /^Weekly report didn’t start: #marketing isn’t available to Scout\. Choose another Channel, then try again\.$/],
    ['agent_unavailable', [{ key: 'weekly', reason: 'agent_unavailable' }], /^Weekly report didn’t start: Scout is turned off\. Turn it on, then try again\.$/],
    ['interrupted', [{ key: 'weekly', reason: 'interrupted' }], /^Weekly report didn’t start\. Try again\.$/],
  ];
  for (const [name, released, sentence] of cases) {
    const after = { ...both, schedules: both.schedules.filter(({ key }) => released.some((entry) => entry.key === key)) };
    const page = await harness({
      setup: both,
      handle: (path, method) => {
        if (method !== 'POST' || path !== `/admin/api/agents/${AGENT_ID}/pending-setup/start`) return undefined;
        page.setSetup(after);
        return respond({ started: both.schedules.map(({ key }) => key).filter((key) => !released.some((entry) => entry.key === key)), released, pendingSetup: after });
      },
    });
    await page.click({ 'data-action': 'agent-setup-start' });
    const alert = page.card().match(/<p class="field-error" role="alert">([^<]*)<\/p>/)?.[1];
    assert.ok(alert, name);
    assert.match(visibleText(alert).trim(), sentence, name);
  }
});

const REFUSALS: Array<[string, number, RegExp]> = [
  ['forbidden', 403, /^Only the person who created Scout can finish its setup\.$/],
  ['not_found', 404, /^This setup has already been finished\.$/],
  ['conflict', 409, /^Scout changed while this was saving\. This card now shows the latest; try again\.$/],
  ['agent_unavailable', 409, /^Scout is turned off\. Turn it on, then try again\.$/],
  ['channel_unavailable', 409, /^You can’t post in #marketing\. Choose another Channel\.$/],
  ['agent_not_in_channel', 409, /^Scout isn’t answering in #marketing yet\. Once it is, choose Start schedules\.$/],
  ['scheduling_unavailable', 409, /^Schedules can’t start right now\. Try again later\.$/],
  ['slack_unavailable', 503, /^Slack didn’t answer just now\. Try again in a moment\.$/],
  ['cross_origin_denied', 403, /^That didn’t go through\. Reload this page and try again\.$/],
  ['internal_error', 500, /^Something went wrong\. Try again\.$/],
];

for (const [error, status, sentence] of REFUSALS) {
  test(`a start refused with ${error} says so plainly, and the card reads the server again`, async () => {
    const page = await harness({
      setup: waiting({ channel: { id: CHANNEL_ID, label: 'marketing', agentAnswers: true, creatorMayPost: true } }),
      handle: (path, method) => method === 'POST' && path === `/admin/api/agents/${AGENT_ID}/pending-setup/start`
        ? respond({ error }, status)
        : undefined,
    });
    const readsBefore = setupReads(page.requests).length;
    await page.click({ 'data-action': 'agent-setup-start' });
    const alert = page.card().match(/<p class="field-error" role="alert">([^<]*)<\/p>/)?.[1];
    assert.ok(alert, error);
    assert.match(visibleText(alert).trim(), sentence);
    assert.ok(setupReads(page.requests).length > readsBefore, `${error}: read again`);
  });
}

test('every refusal the setup routes answer has its own sentence', async () => {
  const { readFileSync } = await import('node:fs');
  const routes = readFileSync(new URL('../src/admin/agent-pending-setup-api.ts', import.meta.url), 'utf8');
  const codes = [...routes.matchAll(/^ {2}([a-z_]+): (?:403|404|409|503),$/gm)].map(([, code]) => code!);
  assert.ok(codes.length >= 8, codes.join(' '));
  for (const code of [...codes, 'cross_origin_denied', 'invalid_request', 'internal_error']) {
    if (code === 'invalid_request') continue;
    assert.ok(REFUSALS.some(([error]) => error === code), `${code} has a test and a sentence`);
  }
});

test('a Channel add the server refuses shows its own words and starts nothing', async () => {
  const page = await harness({
    handle: (path, method) => method === 'POST' && path === `/admin/api/agents/${AGENT_ID}/channels`
      ? respond({ error: 'slack_permission', message: 'Slack needs an Owner to allow this.' }, 409)
      : undefined,
  });
  await page.click({ 'data-action': 'agent-setup-start' });
  assert.equal(posts(page.requests, '/pending-setup/start').length, 0);
  assert.match(page.card(), /<p class="field-error" role="alert">Slack needs an Owner to allow this\.<\/p>/);
});

test('removing a schedule that already started says so', async () => {
  const page = await harness({
    handle: (path, method) => method === 'POST' && path === `/admin/api/agents/${AGENT_ID}/pending-setup/change`
      ? respond({ error: 'not_found' }, 404)
      : undefined,
  });
  await page.click({ 'data-action': 'agent-setup-remove', 'data-key': 'weekly' });
  await page.click({ 'data-action': 'agent-setup-remove-confirm', 'data-key': 'weekly' });
  assert.match(page.card(), /<p class="field-error" role="alert">That schedule has already started or been removed\.<\/p>/);
});

test('coming back to the page reads the card again', async () => {
  const page = await harness();
  const before = setupReads(page.requests).length;
  page.setSetup(waiting({ services: [{ service: 'linear', required: true, state: 'connected' }, waiting().services[1]!] }));
  await page.focus();
  assert.ok(setupReads(page.requests).length > before);
  assert.match(page.text(), /Linear connected/);
});

/**
 * The C4 probe, for every service a recipe may name: the card's Connect opens
 * Admin's own connection flow for it on this Agent's page. On Chickpea Cloud,
 * where the host runs the managed connectors, that is the connection form for
 * every service. A self-hosted deployment without a Composio project gets
 * Admin's Composio setup first for the managed ones, as its Connections tab does.
 */
for (const deployment of ['hosted', 'self-hosted without Composio'] as const) {
  test(`every catalog service a recipe may name opens its connection flow from the card (${deployment})`, async () => {
    const hosted = deployment === 'hosted';
    const opened: Record<'form' | 'composio setup' | 'nothing', string[]> = { form: [], 'composio setup': [], nothing: [] };
    for (const preset of CONNECTION_CATALOG_PRESETS) {
      const page = await harness({
        managed: hosted,
        page: { selfHosted: !hosted },
        setup: waiting({ services: [{ service: preset.id, required: true, state: 'not_connected' }], schedules: [] }),
      });
      await page.click({ 'data-action': 'agent-setup-connect', 'data-service': preset.id });
      const html = page.html();
      const outcome = /data-action="connection-account-create"/.test(html) ? 'form'
        : /data-role="composio-setup-dialog"/.test(html) ? 'composio setup' : 'nothing';
      opened[outcome].push(preset.id);
      if (outcome === 'nothing') assert.match(page.card(), /Chickpea can(?:’|&#39;)t connect /, preset.id);
    }
    assert.deepEqual(opened.nothing, [], 'every service opens something');
    if (hosted) {
      assert.deepEqual(opened['composio setup'], []);
      assert.equal(opened.form.length, CONNECTION_CATALOG_PRESETS.length);
    } else {
      const managedOnly = CONNECTION_CATALOG_PRESETS.filter((preset) => 'managedToolkit' in preset).map(({ id }) => id);
      assert.deepEqual(opened['composio setup'], managedOnly);
    }
  });
}
