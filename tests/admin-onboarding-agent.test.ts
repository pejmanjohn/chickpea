import assert from 'node:assert/strict';
import vm from 'node:vm';
import { test } from 'node:test';

import { onboardingAgentConnect } from '../src/management/connect.ts';
import { adminUiStylesheet, renderAdminPageWithInlineAssets as renderAdminPage } from './helpers/admin-ui.ts';

// Plugin-first onboarding, as the Admin script draws it from the onboarding
// view: Connect your coding agent, the setup companion, Say hi after Skip,
// and Ready. The script runs here the way the browser runs it, inside a fake
// document, driven through its own document-level listeners. The step bar and
// scenes are the server's (src/admin/onboarding-steps.ts and
// onboarding-scenes.ts); this file sets them in the page config so it tests
// only what the script does with them.

interface FakeResponse {
  ok: boolean;
  status: number;
  text(): Promise<string>;
}

type Listener = (event: { target: unknown; preventDefault?(): void }) => void;

type Stage = 'connect_agent' | 'agent_setup' | 'try' | 'complete';

interface Companion {
  app: string | null;
  drafted: boolean;
  teammate: { name: string; handle: string | null; avatarUrl: string | null; slackUrl: string | null; slackThread: boolean } | null;
  connections: Array<{ ref: string; service: string; state: 'pending' | 'connected' | 'needs_attention' }>;
  practice: { state: 'unavailable' | 'waiting' | 'running' | 'done'; answered?: number };
  replied: boolean;
}

interface View {
  stage: Stage;
  revision: string;
  workspace: { id: string; name: string };
  channel: null;
  providerId: null;
  modelId: null;
  slackAppId: string;
  tryStartedAt: number;
  completedAt: number | null;
  connectAgentSkipped: boolean;
  connectAgent?: unknown;
  companion?: Companion | undefined;
}

const ORIGIN = 'https://app.chickpea.co';
const PROMPT = `Install the Chickpea plugin and set up my first Slack teammate using ${ORIGIN}/onboard.md`;
// The server's own step on Chickpea Cloud, which has a published plugin build.
const CONNECT_AGENT = onboardingAgentConnect(ORIGIN);

// The server's three steps on Chickpea's models, and a stand-in scene per stage.
const STEPS = [
  { id: 'slack', label: 'Add to Slack', note: 'Your workspace' },
  { id: 'agent', label: 'Connect agent', note: 'Optional' },
  { id: 'try', label: 'First teammate' },
];
const scene = (id: string, caption: string) =>
  `<aside class="onboarding-scene onboarding-tone-sage" data-scene="${id}"><div class="onboarding-arch"><img class="onboarding-pose" src="/onboarding/pose-${id}.webp" alt=""></div><p class="onboarding-caption">${caption}</p></aside>`;
const SCENES = {
  'connect-agent': scene('connect-agent', 'Let’s build together.'),
  'agent-setup': scene('agent-setup', 'Your coding agent is on it.'),
  try: scene('try', 'Come say hi in Slack!'),
  ready: scene('ready', 'We did it!'),
};

const CONNECTION_REF = 'conn_4f9a2c7e1b';
const HELLO_THREAD_URL = 'https://slack.com/archives/D0HELLO/p1796371295028349?thread_ts=1796371295.028349&cid=D0HELLO';
const HELLO_THREAD_HREF = HELLO_THREAD_URL.replaceAll('&', '&amp;');
const TEAMMATE = { name: 'Order Desk', handle: 'order-desk', avatarUrl: '/chickpea-avatars/agent-defaults/01-sage.png', slackUrl: HELLO_THREAD_URL, slackThread: true };
/** A teammate whose hello's place is unknown: the link opens the Chickpea app. */
const APP_LINK_TEAMMATE = { ...TEAMMATE, slackUrl: 'https://slack.com/app_redirect?app=A_ORDER&team=T_ACME', slackThread: false };
const REPLY_HINT = 'Reply in the thread under Order Desk\u2019s hello.';

function companion(fields: Partial<Companion> = {}): Companion {
  return { app: 'Claude Code', drafted: false, teammate: null, connections: [], practice: { state: 'waiting' }, replied: false, ...fields };
}

function view(stage: Stage, fields: Partial<View> = {}): View {
  return {
    stage,
    revision: JSON.stringify({ stage, n: 1 }),
    workspace: { id: 'T_ACME', name: 'Acme Corp' },
    channel: null,
    providerId: null,
    modelId: null,
    slackAppId: 'A_CHICKPEA',
    tryStartedAt: 1_800_000_000_000,
    completedAt: stage === 'complete' ? 1_800_000_100_000 : null,
    connectAgentSkipped: false,
    ...(stage === 'connect_agent' ? { connectAgent: CONNECT_AGENT } : {}),
    ...(stage === 'agent_setup' || stage === 'complete' ? { companion: companion() } : {}),
    ...fields,
  };
}

function jsonResponse(body: unknown, status = 200): FakeResponse {
  return { ok: status >= 200 && status < 300, status, async text() { return JSON.stringify(body); } };
}

async function flushAsync(): Promise<void> {
  for (let index = 0; index < 8; index += 1) await new Promise<void>((resolve) => { setImmediate(resolve); });
}

function actionTarget(attributes: Record<string, string>) {
  const classes = new Set<string>();
  return {
    textContent: 'Copy',
    classList: { add: (name: string) => classes.add(name), remove: (name: string) => classes.delete(name), has: (name: string) => classes.has(name) },
    closest(selector: string) { return selector === '[data-action]' ? this : null; },
    getAttribute(name: string) { return attributes[name] ?? null; },
  };
}

/** The visible words: tags dropped, attribute values with them. */
function visibleText(html: string): string {
  return html.replace(/<[^>]*>/g, ' ')
    .replace(/&#(\d+);/g, (_entity, code: string) => String.fromCharCode(Number(code)))
    .replace(/&amp;/g, '&')
    .replace(/&[a-z]+;/g, ' ')
    .replace(/\s+/g, ' ');
}

function stepBar(html: string): string[] {
  const bar = html.slice(html.indexOf('<ol class="onboarding-orientation"'), html.indexOf('</ol>'));
  return [...bar.matchAll(/<li class="([^"]*)"[^>]*><span class="onboarding-step-label">([^<]*)<\/span>(?:<span class="onboarding-step-note">([^<]*)<\/span>)?/g)]
    .map((match) => `${match[2]} (${match[1] || 'next'}${match[3] ? `, ${match[3]}` : ''})`);
}

interface HarnessOptions {
  onboarding: View;
  /** Answers the connect-agent post before the fake journey does. */
  connectAgent?: (body: { expectedRevision: string; skipped: boolean }, attempt: number) => FakeResponse | undefined;
  clipboard?: 'ok' | 'missing' | 'reject';
}

function runHarness(options: HarnessOptions) {
  let appHtml = '';
  const renders: string[] = [];
  const app = {
    get innerHTML() { return appHtml; },
    set innerHTML(html: string) { appHtml = html; renders.push(html); },
    className: '',
    removeAttribute() {},
  };
  const listeners: Record<string, Listener[]> = {};
  const fetchCalls: Array<{ path: string; method: string; body: unknown }> = [];
  const copies: string[] = [];
  const timers: Array<{ ms: number; fn: () => void; cleared: boolean }> = [];
  const clock = { now: 1_800_000_000_000 };
  let journey = options.onboarding;
  let connectAgentPosts = 0;
  let failingReads = 0;

  const document = {
    title: 'Chickpea · /admin',
    visibilityState: 'visible',
    activeElement: null,
    getElementById(id: string) {
      if (id === 'app') return app;
      if (id === 'modal-root') return { innerHTML: '' };
      return null;
    },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    addEventListener(type: string, listener: Listener) { (listeners[type] ??= []).push(listener); },
    createElement() { return { style: {}, setAttribute() {}, appendChild() {}, submit() {} }; },
  };

  const fetch = (path: string, init?: { method?: string; body?: string }): Promise<FakeResponse> => {
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(init.body) as unknown : undefined;
    fetchCalls.push({ path, method, body });
    if (path === '/admin/api/onboarding' && method === 'GET') {
      if (failingReads > 0) {
        failingReads -= 1;
        return Promise.resolve(jsonResponse({ error: 'unavailable' }, 503));
      }
      return Promise.resolve(jsonResponse(journey));
    }
    if (path === '/admin/api/onboarding/connect-agent' && method === 'POST') {
      connectAgentPosts += 1;
      const post = body as { expectedRevision: string; skipped: boolean };
      const answered = options.connectAgent?.(post, connectAgentPosts);
      if (answered) return Promise.resolve(answered);
      if (post.expectedRevision !== journey.revision) return Promise.resolve(jsonResponse({ error: 'onboarding_changed' }, 409));
      journey = post.skipped
        ? { ...view('try'), connectAgentSkipped: true, revision: JSON.stringify({ stage: 'try', skipped: true }) }
        : { ...view('connect_agent'), revision: JSON.stringify({ stage: 'connect_agent', back: true }) };
      return Promise.resolve(jsonResponse(journey));
    }
    return Promise.resolve(jsonResponse({ error: 'not_found' }, 404));
  };

  const location = {
    pathname: '/admin/onboarding', search: '', hash: '', origin: ORIGIN, href: `${ORIGIN}/admin/onboarding`, assign() {},
  };
  const history = {
    pushState(_state: unknown, _title: string, path: string) { location.pathname = String(path).split('?')[0]!; },
    replaceState(_state: unknown, _title: string, path: string) { location.pathname = String(path).split('?')[0]!; },
  };
  const sessionStorage = { getItem() { return null; }, setItem() {}, removeItem() {} };
  const clipboard = options.clipboard ?? 'ok';
  const navigator = clipboard === 'missing' ? {} : {
    clipboard: {
      writeText(text: string) {
        if (clipboard === 'reject') return Promise.reject(new Error('denied'));
        copies.push(text);
        return Promise.resolve();
      },
    },
  };
  const setTimeoutFake = (fn: () => void, ms: number) => {
    const timer = { ms, fn, cleared: false };
    timers.push(timer);
    return timer;
  };
  const clearTimeoutFake = (timer: { cleared: boolean } | null) => { if (timer) timer.cleared = true; };
  class FakeDate extends Date {
    static override now() { return clock.now; }
  }

  const html = renderAdminPage({
    selfHosted: false,
    billingOffered: true,
    installationOwner: true,
    // The server's own page input; steps and scenes are set below.
    onboarding: { initial: options.onboarding } as never,
  });
  const inline = html.match(/<script>([\s\S]*?)<\/script>/)?.[1];
  assert.ok(inline, 'admin page should include one inline script');
  const script = inline.replace(/window\.__chickpeaAdminConfig = (.*);\n/, (_whole, json: string) => {
    const config = JSON.parse(json) as { onboarding: Record<string, unknown> };
    config.onboarding = { ...config.onboarding, initial: options.onboarding, steps: STEPS, scenes: SCENES };
    return `window.__chickpeaAdminConfig = ${JSON.stringify(config)};\n`;
  });

  vm.runInNewContext(script, {
    document,
    fetch,
    console,
    URL,
    URLSearchParams,
    navigator,
    Date: FakeDate,
    setTimeout: setTimeoutFake,
    clearTimeout: clearTimeoutFake,
    window: {
      addEventListener() {},
      scrollTo() {},
      scrollX: 0, scrollY: 0, pageXOffset: 0, pageYOffset: 0,
      open() { return null; },
      setTimeout: setTimeoutFake,
      location, history, sessionStorage,
    },
    sessionStorage,
    history,
    location,
  }, { filename: 'admin-onboarding-agent.js' });

  const fire = (type: string, target: unknown) => { for (const listener of listeners[type] ?? []) listener({ target, preventDefault() {} }); };
  const POLL_DELAYS = [1000, 2000, 5000, 15000];
  const pendingPolls = () => timers.filter((timer) => !timer.cleared && POLL_DELAYS.includes(timer.ms));
  return {
    app,
    renders,
    document,
    fetchCalls,
    copies,
    timers,
    clock,
    setJourney(next: View) { journey = next; },
    failReads(count: number) { failingReads = count; },
    click(attributes: Record<string, string>) {
      const target = actionTarget(attributes);
      fire('click', target);
      return target;
    },
    setVisibility(visibility: 'visible' | 'hidden') {
      document.visibilityState = visibility;
      fire('visibilitychange', document);
    },
    /** Runs the next scheduled onboarding poll and returns its delay. */
    async poll(): Promise<number> {
      const timer = pendingPolls()[0];
      assert.ok(timer, 'a poll is scheduled');
      timer.cleared = true;
      timer.fn();
      await flushAsync();
      return timer.ms;
    },
    scheduledPolls() {
      return pendingPolls().map((timer) => timer.ms);
    },
    connectAgentPosts: () => fetchCalls.filter(({ path, method }) => path === '/admin/api/onboarding/connect-agent' && method === 'POST'),
  };
}

const panel = (html: string) => html.slice(html.indexOf('<div class="onboarding-stage"'));

test('Connect your coding agent: one prompt with one Copy, the agents it works with, every client\'s commands under one disclosure, and Skip', async () => {
  const page = runHarness({ onboarding: view('connect_agent') });
  await flushAsync();
  const html = page.app.innerHTML;
  assert.match(html, /<aside class="onboarding-scene onboarding-tone-sage" data-scene="connect-agent">/, 'the scene renders its pose');
  assert.deepEqual(stepBar(html), ['Add to Slack (complete, Done)', 'Connect agent (active, Optional)', 'First teammate (next)']);
  const stage = panel(html);
  assert.ok(stage.includes('<p class="onboarding-eyebrow">Step 2 of 3 &middot; Optional</p><h1 class="onboarding-title">Connect your coding agent</h1>'));
  assert.doesNotMatch(stage, /role="tab|mcp-client-tab|onboarding-agent-tab|data-client=/, 'no client tabs');
  assert.ok(stage.includes(`<div class="command-box onboarding-agent-prompt"><code>${PROMPT}</code><button type="button" class="btn btn-soft" data-action="onboarding-copy" data-copy="prompt">Copy</button></div>`));
  assert.equal((stage.match(/data-copy="prompt"/g) ?? []).length, 1, 'one Copy for the prompt');

  const worksWith = stage.match(/<div class="onboarding-works-with">([\s\S]*?)<\/div>/)?.[1] ?? '';
  assert.match(worksWith, /^<span>Works with<\/span>/);
  const marks = [...worksWith.matchAll(/<span class="onboarding-works-with-agent"><svg viewBox="[\d. ]+" fill="currentColor" aria-hidden="true" focusable="false">((?:<path d="[^"]+"\/>)+)<\/svg>([^<]+)<\/span>/g)];
  assert.deepEqual(marks.map((match) => match[2]), ['Claude Code', 'Codex', 'Grok Build', 'Antigravity', 'Any MCP agent']);
  assert.equal(worksWith.replace(/<span class="onboarding-works-with-agent">[\s\S]*?<\/span>/g, ''), '<span>Works with</span>', 'nothing else in the row');
  assert.doesNotMatch(worksWith, /fill="#|style=|<image|href=/, 'single-color marks, nothing loaded');
  assert.ok(stage.indexOf('onboarding-agent-prompt') < stage.indexOf('onboarding-works-with'), 'the row sits under the prompt');

  assert.equal((stage.match(/<details/g) ?? []).length, 1, 'one disclosure for every client');
  const details = stage.match(/<details class="alt onboarding-agent-commands"><summary>Or install from the terminal<\/summary>([\s\S]*?)<\/details>/)?.[1];
  assert.ok(details, 'the disclosure, closed, under its label');
  const clients = [...details.matchAll(/<div class="onboarding-agent-client"><p class="onboarding-agent-client-name">([^<]+)<\/p>((?:<div class="command-box">[\s\S]*?<\/div>)+)<\/div>/g)]
    .map((match) => [match[1], [...match[2]!.matchAll(/<code>([^<]*)<\/code><button type="button" class="btn btn-soft btn-sm" data-action="onboarding-copy" data-copy="([^"]+)">Copy<\/button>/g)].map((box) => [box[2], box[1]!.replaceAll('&amp;', '&')])]);
  assert.deepEqual(clients, [
    ['Claude Code', [['command-claude-code-0', 'claude plugin marketplace add pejmanjohn/chickpea-plugin && claude plugin install chickpea@chickpea']]],
    ['Codex', [['command-codex-0', 'codex plugin marketplace add pejmanjohn/chickpea-plugin && codex plugin add chickpea@chickpea && codex mcp login chickpea']]],
    // Grok Build has no verified plugin or CLI command: the server URL only.
    ['Grok Build', [['command-grok-build-0', `${ORIGIN}/mcp`]]],
    ['Antigravity', [['command-antigravity-0', 'agy plugin install https://github.com/pejmanjohn/chickpea-plugin/tree/main/plugins/chickpea']]],
    ['Any MCP agent', [['command-other-0', `${ORIGIN}/mcp`], ['command-other-1', 'npx skills add pejmanjohn/chickpea-plugin']]],
  ]);
  assert.ok(stage.indexOf('onboarding-works-with') < stage.indexOf('<details'), 'the disclosure sits under the row');
  assert.ok(stage.includes('<div class="agent-foot"><p class="onboarding-status" role="status">Waiting for your coding agent</p><button type="button" class="btn btn-ghost" data-action="onboarding-connect-agent-skip">Skip for now</button></div>'));
  assert.doesNotMatch(stage, /Next, paste|Copy and switch|onboarding\.md|plugin\.json/);
  assert.equal(page.document.title, 'Chickpea · /admin', 'the page keeps its own title');
});

test('a deployment without a plugin build folds its direct commands under Or connect manually', async () => {
  const origin = 'https://chickpea.example.test';
  const page = runHarness({ onboarding: view('connect_agent', { connectAgent: onboardingAgentConnect(origin) }) });
  await flushAsync();
  const stage = panel(page.app.innerHTML);
  assert.match(stage, /<details class="alt onboarding-agent-commands"><summary>Or connect manually<\/summary>/);
  assert.doesNotMatch(stage, /plugin install|plugin add|npx skills/);
  assert.ok(stage.includes(`<code>agy mcp add chickpea ${origin}/mcp</code><button type="button" class="btn btn-soft btn-sm" data-action="onboarding-copy" data-copy="command-antigravity-0">Copy</button>`));
  assert.match(stage, /<div class="onboarding-works-with">/, 'the same agents, whatever the deployment');
});

test('Copy copies exactly the prompt or that client\'s command and says so on the button, without redrawing the page', async () => {
  const page = runHarness({ onboarding: view('connect_agent') });
  await flushAsync();
  const renders = page.renders.length;
  const prompt = page.click({ 'data-action': 'onboarding-copy', 'data-copy': 'prompt' });
  await flushAsync();
  assert.deepEqual(page.copies, [PROMPT]);
  assert.equal(prompt.textContent, 'Copied');
  assert.ok(prompt.classList.has('copied'));
  assert.equal(page.renders.length, renders, 'an open disclosure stays open');

  const expected = [PROMPT];
  for (const client of CONNECT_AGENT.clients) {
    for (const [index, command] of client.commands.entries()) {
      const button = page.click({ 'data-action': 'onboarding-copy', 'data-copy': `command-${client.id}-${index}` });
      await flushAsync();
      expected.push(command);
      assert.equal(button.textContent, 'Copied', `${client.id} ${index}`);
    }
  }
  assert.deepEqual(page.copies, expected);
  assert.equal(page.renders.length, renders);

  // A key the page never drew copies nothing.
  for (const copy of ['command-0', 'command-codex-1', 'command-cursor-0', 'command-codex-']) {
    const button = page.click({ 'data-action': 'onboarding-copy', 'data-copy': copy });
    await flushAsync();
    assert.equal(button.textContent, 'Copy', copy);
  }
  assert.deepEqual(page.copies, expected);

  for (const clipboard of ['missing', 'reject'] as const) {
    const failing = runHarness({ onboarding: view('connect_agent'), clipboard });
    await flushAsync();
    const button = failing.click({ 'data-action': 'onboarding-copy', 'data-copy': 'prompt' });
    await flushAsync();
    assert.equal(button.textContent, 'Copy failed', clipboard);
  }
});

test('Skip for now leads to Say hi in Slack with the agent step marked Skipped, and the back link returns', async () => {
  const page = runHarness({ onboarding: view('connect_agent') });
  await flushAsync();
  page.click({ 'data-action': 'onboarding-connect-agent-skip' });
  await flushAsync();
  assert.deepEqual(page.connectAgentPosts().map(({ body }) => body), [{ expectedRevision: view('connect_agent').revision, skipped: true }]);
  const html = page.app.innerHTML;
  assert.match(html, /data-scene="try"/);
  assert.deepEqual(stepBar(html), ['Add to Slack (complete, Done)', 'Connect agent (skipped, Skipped)', 'First teammate (active)']);
  const stage = panel(html);
  assert.match(stage, /<p class="onboarding-eyebrow">Step 3 of 3<\/p><h1 class="onboarding-title">Say hi to Chickpea in Slack<\/h1>/);
  assert.ok(stage.includes('<p class="onboarding-status" role="status">This page moves on when Chickpea replies</p><button type="button" class="back-link" data-action="onboarding-connect-agent-back">&larr; Connect a coding agent instead</button></section>'));

  page.click({ 'data-action': 'onboarding-connect-agent-back' });
  await flushAsync();
  assert.deepEqual(page.connectAgentPosts().at(-1)?.body, { expectedRevision: JSON.stringify({ stage: 'try', skipped: true }), skipped: false });
  assert.match(page.app.innerHTML, /<h1 class="onboarding-title">Connect your coding agent<\/h1>/);
  assert.deepEqual(stepBar(page.app.innerHTML)[1], 'Connect agent (active, Optional)');
});

test('Say hi without a skip has no back link; Ready after a skip still shows the step as Skipped', async () => {
  const trying = runHarness({ onboarding: view('try') });
  await flushAsync();
  assert.doesNotMatch(trying.app.innerHTML, /back-link|Connect a coding agent instead/);

  const ready = runHarness({ onboarding: view('complete', { connectAgentSkipped: true, companion: undefined }) });
  await flushAsync();
  assert.deepEqual(stepBar(ready.app.innerHTML), ['Add to Slack (complete, Done)', 'Connect agent (skipped, Skipped)', 'First teammate (complete, Done)']);
  assert.match(ready.app.innerHTML, /<h1 class="onboarding-title">Chickpea is ready!<\/h1>/, 'without a teammate, today\'s Ready');
});

test('a skip that meets a journey changed in another window reads it again and tries once more, then stops', async () => {
  const stale = view('connect_agent', { revision: 'stale' });
  const page = runHarness({ onboarding: stale });
  page.setJourney(view('connect_agent'));
  await flushAsync();
  page.click({ 'data-action': 'onboarding-connect-agent-skip' });
  await flushAsync();
  assert.deepEqual(page.connectAgentPosts().map(({ body }) => (body as { expectedRevision: string }).expectedRevision), ['stale', view('connect_agent').revision]);
  assert.match(page.app.innerHTML, /Say hi to Chickpea in Slack/);
  assert.doesNotMatch(page.app.innerHTML, /field-error/);

  const twice = runHarness({ onboarding: view('connect_agent'), connectAgent: () => jsonResponse({ error: 'onboarding_changed' }, 409) });
  await flushAsync();
  twice.click({ 'data-action': 'onboarding-connect-agent-skip' });
  await flushAsync();
  assert.equal(twice.connectAgentPosts().length, 2, 'one retry, never a loop');
  assert.match(twice.app.innerHTML, /<span class="field-error" role="alert">Setup changed in another window\. Refresh to continue from the latest step\.<\/span>/);
  assert.match(twice.app.innerHTML, /data-action="onboarding-connect-agent-skip">Skip for now<\/button>/, 'Skip stays available');

  const settled = runHarness({ onboarding: view('connect_agent', { revision: 'stale' }) });
  settled.setJourney({ ...view('try'), connectAgentSkipped: true });
  await flushAsync();
  settled.click({ 'data-action': 'onboarding-connect-agent-skip' });
  await flushAsync();
  assert.equal(settled.connectAgentPosts().length, 1, 'a skip another window already made is not sent again');
  assert.match(settled.app.innerHTML, /Say hi to Chickpea in Slack/);
});

test('the companion while drafting: each row says where it happens, and nothing claims what Chickpea does not know', async () => {
  const page = runHarness({ onboarding: view('agent_setup') });
  await flushAsync();
  const html = page.app.innerHTML;
  assert.match(html, /<p class="onboarding-caption">Claude Code is on it\.<\/p>/, 'the scene names the known app');
  assert.deepEqual(stepBar(html), ['Add to Slack (complete, Done)', 'Connect agent (complete, Done)', 'First teammate (active)']);
  const stage = panel(html);
  assert.ok(stage.includes('<section class="onboarding-panel"><span class="onboarding-success-badge">Claude Code connected</span><h1 class="onboarding-title">Keep going in Claude Code</h1>' +
    '<p class="onboarding-lede">Finish building your first teammate in Claude Code. Come back here only when a tool needs a sign-in.</p>'));
  const rows = [...stage.matchAll(/<div class="onboarding-check-row([^"]*)" role="listitem">([\s\S]*?)<\/div>(?=<div class="onboarding-check-row|<\/div><div class="agent-foot")/g)]
    .map((match) => visibleText(match[2]!).trim() + (match[1] ? ` [${match[1].trim()}]` : ''));
  assert.deepEqual(rows, [
    '✓ Connect Claude Code Done',
    'Draft & create teammate Claude Code is finding a job worth handing off In Claude Code [is-active]',
    '3 Connect tools You’ll sign in here if Claude Code asks Here',
    '4 Test drive answers Practice questions first In Claude Code',
    '5 Try it in Slack Say hi to your new teammate In Slack',
  ]);
  assert.ok(stage.includes('<div class="agent-foot"><p class="onboarding-status" role="status">Syncing in the background</p><button type="button" class="btn btn-ghost" data-action="onboarding-open-dashboard">Go to dashboard <span aria-hidden="true">&rarr;</span></button></div>'));
});

test('a drafted proposal waits for a yes in the coding agent; an unknown app reads as your coding agent', async () => {
  const page = runHarness({ onboarding: view('agent_setup', { companion: companion({ app: null, drafted: true }) }) });
  await flushAsync();
  const text = visibleText(panel(page.app.innerHTML));
  assert.match(page.app.innerHTML, /<p class="onboarding-caption">Your coding agent is on it\.<\/p>/);
  assert.match(text, /Your coding agent connected Keep going in your coding agent Finish building your first teammate in your coding agent\./);
  assert.match(text, /Connect your coding agent Done/);
  assert.match(text, /Draft & create teammate A proposal is ready\. Say yes in your coding agent to create it In your agent/);
  assert.match(text, /You’ll sign in here if your coding agent asks/);
  assert.doesNotMatch(text, /Claude Code|<App>|null|undefined/);
});

test('a connection that needs the person asks here, in a form that posts its connection to a new tab, and names the tab', async () => {
  const signin = companion({
    drafted: true,
    teammate: TEAMMATE,
    connections: [{ ref: CONNECTION_REF, service: 'Notion', state: 'pending' }, { ref: 'conn_2', service: 'Gmail', state: 'connected' }],
  });
  const page = runHarness({ onboarding: view('agent_setup', { companion: signin }) });
  await flushAsync();
  const stage = panel(page.app.innerHTML);
  assert.ok(stage.includes('<div class="onboarding-check-row" role="listitem"><span class="check-done" aria-hidden="true">&#10003;</span><div class="onboarding-check-copy"><strong>Draft &amp; create teammate</strong><span><img class="mini-av" src="/chickpea-avatars/agent-defaults/01-sage.png" alt="" width="32" height="32">Order Desk (@order-desk)</span></div><span class="where where-done">Done</span></div>'));
  assert.ok(stage.includes('<div class="onboarding-check-row is-ask" role="listitem"><span class="check-active" aria-hidden="true"></span><div class="onboarding-check-copy"><strong>Connect Notion</strong><span>Sign in here so Order Desk can use Notion</span></div>' +
    `<form class="onboarding-connect-form" method="post" action="/admin/onboarding/connect" target="_blank"><input type="hidden" name="connection" value="${CONNECTION_REF}"><button type="submit" class="btn btn-primary btn-sm">Connect Notion</button></form></div>`));
  assert.match(stage, /<strong>Gmail connected<\/strong><\/div><span class="where where-done">Done<\/span>/);
  assert.match(visibleText(stage), /Try it in Slack Say hi to your new teammate In Slack/, 'Slack waits for the sign-in');
  assert.equal(page.document.title, 'Connect Notion · Chickpea');

  const again = runHarness({ onboarding: view('agent_setup', { companion: { ...signin, connections: [{ ref: CONNECTION_REF, service: 'Notion', state: 'needs_attention' }], practice: { state: 'unavailable' } } }) });
  await flushAsync();
  assert.match(panel(again.app.innerHTML), /<strong>Reconnect Notion<\/strong><span>Sign in again so Order Desk can use Notion<\/span>[\s\S]*>Reconnect Notion<\/button><\/form>/);
  assert.doesNotMatch(again.app.innerHTML, /Open @order-desk in Slack/, 'with nothing else left, Slack still waits for the sign-in');
});

test('practice rows: running, done with or without a count, left out where practice runs are unavailable, and never a pass count', async () => {
  const at = async (practice: Companion['practice']) => {
    const page = runHarness({ onboarding: view('agent_setup', { companion: companion({ teammate: TEAMMATE, drafted: true, practice }) }) });
    await flushAsync();
    return visibleText(panel(page.app.innerHTML));
  };
  assert.match(await at({ state: 'running' }), /Test drive answers Running practice questions In Claude Code/);
  assert.match(await at({ state: 'done', answered: 3 }), /Test drive answers 3 practice questions answered Done/);
  assert.match(await at({ state: 'done', answered: 1 }), /1 practice question answered/);
  assert.match(await at({ state: 'done' }), /Test drive answers Practice questions answered Done/);
  const unavailable = await at({ state: 'unavailable' });
  assert.doesNotMatch(unavailable, /Test drive|practice/);
  for (const text of [await at({ state: 'done', answered: 3 }), unavailable]) assert.doesNotMatch(text, /checks? passed|of 3|3\/3/);
});

test('with every step done, Try it in Slack opens the hello\'s thread; a teammate with no tools skips the tools row', async () => {
  const tested = companion({
    drafted: true, teammate: TEAMMATE,
    connections: [{ ref: CONNECTION_REF, service: 'Notion', state: 'connected' }],
    practice: { state: 'done', answered: 3 },
  });
  const page = runHarness({ onboarding: view('agent_setup', { companion: tested }) });
  await flushAsync();
  const stage = panel(page.app.innerHTML);
  assert.ok(stage.includes('<div class="onboarding-check-row is-active" role="listitem"><span class="check-active" aria-hidden="true"></span><div class="onboarding-check-copy"><strong>Try it in Slack</strong>' +
    '<a class="btn btn-soft btn-sm" href="' + HELLO_THREAD_HREF + '" target="_blank" rel="noopener noreferrer"><span class="onboarding-slack-logo slack-logo-image" aria-hidden="true"></span>Open @order-desk in Slack</a></div><span class="where where-slack">In Slack</span></div>'));
  assert.doesNotMatch(visibleText(stage), /Reply in the thread/, 'the link itself opens the thread');
  assert.equal(page.document.title, 'Chickpea · /admin', 'nothing waits for the person');

  const noTools = runHarness({ onboarding: view('agent_setup', { companion: companion({ teammate: TEAMMATE, practice: { state: 'unavailable' } }) }) });
  await flushAsync();
  const text = visibleText(panel(noTools.app.innerHTML));
  assert.doesNotMatch(text, /Connect tools/);
  assert.match(text, /Open @order-desk in Slack/);

  const unsafe = runHarness({ onboarding: view('agent_setup', { companion: companion({ teammate: { ...TEAMMATE, slackUrl: 'javascript:alert(1)', avatarUrl: '//evil.example/a.png' }, practice: { state: 'unavailable' } }) }) });
  await flushAsync();
  assert.doesNotMatch(unsafe.app.innerHTML, /javascript:|evil\.example/);
});

test('Try it in Slack opens the hello as soon as the teammate has a link, while practice waits, runs, or was refused', async () => {
  for (const practice of [{ state: 'waiting' }, { state: 'running', answered: 1 }] as Companion['practice'][]) {
    const page = runHarness({ onboarding: view('agent_setup', { companion: companion({ drafted: true, teammate: TEAMMATE, practice }) }) });
    await flushAsync();
    const stage = panel(page.app.innerHTML);
    assert.ok(stage.includes('<div class="onboarding-check-row is-active" role="listitem"><span class="check-active" aria-hidden="true"></span><div class="onboarding-check-copy"><strong>Try it in Slack</strong>' +
      '<a class="btn btn-soft btn-sm" href="' + HELLO_THREAD_HREF + '" target="_blank" rel="noopener noreferrer"><span class="onboarding-slack-logo slack-logo-image" aria-hidden="true"></span>Open @order-desk in Slack</a></div><span class="where where-slack">In Slack</span></div>'), practice.state);
    const text = visibleText(stage);
    assert.match(text, practice.state === 'running' ? /Test drive answers Running practice questions In Claude Code/ : /Test drive answers Practice questions first In Claude Code/, 'the practice row keeps its own state');
    assert.ok(text.indexOf('Test drive answers') < text.indexOf('Try it in Slack'), 'practice, then Slack');
    assert.equal(page.document.title, 'Chickpea · /admin', 'only a sign-in or Ready names the tab');
  }

  const signin = runHarness({ onboarding: view('agent_setup', { companion: companion({ teammate: TEAMMATE, connections: [{ ref: CONNECTION_REF, service: 'Notion', state: 'pending' }], practice: { state: 'done', answered: 3 } }) }) });
  await flushAsync();
  assert.doesNotMatch(signin.app.innerHTML, /Open @order-desk in Slack/, 'a sign-in still comes first: a reply ends onboarding, and Ready has no Connect button');

  const linkless = runHarness({ onboarding: view('agent_setup', { companion: companion({ teammate: { ...TEAMMATE, slackUrl: null }, practice: { state: 'waiting' } }) }) });
  await flushAsync();
  assert.match(visibleText(panel(linkless.app.innerHTML)), /Try it in Slack Say hi to your new teammate In Slack/, 'no link yet, nothing to open');
});

test('when the hello\'s place is unknown, the Slack link opens the Chickpea app and both screens say to reply under the hello', async () => {
  const setup = runHarness({ onboarding: view('agent_setup', { companion: companion({ teammate: APP_LINK_TEAMMATE, practice: { state: 'unavailable' } }) }) });
  await flushAsync();
  assert.ok(panel(setup.app.innerHTML).includes('<strong>Try it in Slack</strong><span>' + REPLY_HINT + '</span>' +
    '<a class="btn btn-soft btn-sm" href="https://slack.com/app_redirect?app=A_ORDER&amp;team=T_ACME" target="_blank" rel="noopener noreferrer">'));

  const ready = runHarness({ onboarding: view('complete', { companion: companion({ teammate: APP_LINK_TEAMMATE, replied: true, practice: { state: 'unavailable' } }) }) });
  await flushAsync();
  assert.match(panel(ready.app.innerHTML), new RegExp('Message @order-desk</a></div><p class="hint onboarding-slack-hint">' + REPLY_HINT + '</p></section>'));

  const linkless = runHarness({ onboarding: view('complete', { companion: companion({ teammate: { ...APP_LINK_TEAMMATE, slackUrl: null }, practice: { state: 'unavailable' } }) }) });
  await flushAsync();
  assert.doesNotMatch(panel(linkless.app.innerHTML), /Reply in the thread|Message @/, 'no hint without a link to follow it');
});

test('rows redraw when only the companion changes, at 2 s for two minutes, and stop while the tab is hidden', async () => {
  const page = runHarness({ onboarding: view('agent_setup') });
  await flushAsync();
  assert.deepEqual(page.scheduledPolls(), [2000]);
  page.setJourney(view('agent_setup', { companion: companion({ drafted: true }) }));
  assert.equal(await page.poll(), 2000);
  assert.match(page.app.innerHTML, /A proposal is ready\. Say yes in Claude Code to create it/, 'same revision, new companion, new rows');

  page.clock.now += 119_000;
  assert.equal(await page.poll(), 2000);
  page.clock.now += 2_000;
  assert.equal(await page.poll(), 2000);
  assert.deepEqual(page.scheduledPolls(), [5000], 'every five seconds after two minutes');

  page.setVisibility('hidden');
  assert.deepEqual(page.scheduledPolls(), [], 'a hidden tab never polls');
  const reads = page.fetchCalls.filter(({ path }) => path === '/admin/api/onboarding').length;
  page.setVisibility('visible');
  await flushAsync();
  assert.equal(page.fetchCalls.filter(({ path }) => path === '/admin/api/onboarding').length, reads + 1, 'coming back reads once');
  assert.deepEqual(page.scheduledPolls(), [2000], 'and starts again at its fastest pace');
});

test('Connect your coding agent polls every 2 s and moves to the companion when the agent connects; Say hi keeps its 1 s pace', async () => {
  const page = runHarness({ onboarding: view('connect_agent') });
  await flushAsync();
  assert.deepEqual(page.scheduledPolls(), [2000]);
  page.setJourney({ ...view('agent_setup'), revision: JSON.stringify({ stage: 'agent_setup' }) });
  await page.poll();
  assert.match(page.app.innerHTML, /Keep going in Claude Code/);
  assert.deepEqual(page.scheduledPolls(), [2000]);

  const trying = runHarness({ onboarding: view('try') });
  await flushAsync();
  assert.deepEqual(trying.scheduledPolls(), [1000]);
});

test('a failed check says so and offers Check again, which starts the checks again even when nothing changed', async () => {
  const retry = /<span class="field-error" role="alert">[^<]+<\/span><button type="button" class="btn btn-soft" data-action="retry-onboarding">Check again<\/button>/;
  for (const stage of ['connect_agent', 'agent_setup'] as const) {
    const page = runHarness({ onboarding: view(stage) });
    await flushAsync();
    page.failReads(1);
    await page.poll();
    assert.deepEqual(page.scheduledPolls(), [], `${stage}: a failed check stops the polling`);
    assert.match(panel(page.app.innerHTML), retry, stage);

    page.click({ 'data-action': 'retry-onboarding' });
    await flushAsync();
    assert.doesNotMatch(page.app.innerHTML, /field-error/, `${stage}: the same journey clears the error`);
    assert.deepEqual(page.scheduledPolls(), [2000], `${stage}: and the page checks again`);
  }
});

test('Ready names the teammate from facts only, and the tab title follows it until onboarding is left', async () => {
  const ready = companion({
    drafted: true, teammate: TEAMMATE, replied: true,
    connections: [{ ref: CONNECTION_REF, service: 'Notion', state: 'connected' }],
    practice: { state: 'done', answered: 3 },
  });
  const page = runHarness({ onboarding: view('complete', { companion: ready }) });
  await flushAsync();
  const html = page.app.innerHTML;
  assert.match(html, /data-scene="ready"/);
  const stage = panel(html);
  assert.ok(stage.includes('<span class="onboarding-success-badge">Order Desk is live in Slack</span><p class="onboarding-eyebrow">All set</p><h1 class="onboarding-title">Order Desk is ready!</h1>' +
    '<p class="onboarding-lede">Order Desk (@order-desk) is connected to Notion and answered 3 practice questions. Ask Claude Code anytime to share it with a channel or add a schedule.</p>'));
  assert.ok(stage.includes('<div class="agent-card"><img class="agent-card-avatar" src="/chickpea-avatars/agent-defaults/01-sage.png" alt="" width="96" height="96"><div><div class="agent-card-name"><strong>Order Desk</strong><span>@order-desk</span></div>' +
    '<div class="chips"><span class="chip">Notion</span><span class="chip">3 practice questions answered</span><span class="chip">Claude Code linked</span></div></div></div>'));
  assert.ok(stage.includes('data-action="onboarding-open-dashboard">Open dashboard</button><a class="btn btn-soft" href="' + HELLO_THREAD_HREF + '" target="_blank" rel="noopener noreferrer"><span class="onboarding-slack-logo slack-logo-image" aria-hidden="true"></span>Message @order-desk</a></div></section>'),
    'Message opens the hello\'s thread, with no hint to reply there');
  assert.doesNotMatch(visibleText(stage), /checks|read-only|passed/);
  assert.equal(page.document.title, 'Order Desk is ready! · Chickpea');

  page.click({ 'data-action': 'onboarding-open-dashboard' });
  await flushAsync();
  assert.equal(page.document.title, 'Chickpea · /admin', 'leaving onboarding restores the page title');

  const bare = runHarness({ onboarding: view('complete', { companion: companion({ app: null, teammate: { name: 'Scout', handle: null, avatarUrl: null, slackUrl: null, slackThread: false }, practice: { state: 'unavailable' } }) }) });
  await flushAsync();
  const bareStage = panel(bare.app.innerHTML);
  assert.match(bareStage, /<p class="onboarding-lede">Scout is live in Slack\. Ask your coding agent anytime to share it with a channel or add a schedule\.<\/p>/);
  assert.match(bareStage, /<div class="agent-card"><div><div class="agent-card-name"><strong>Scout<\/strong><\/div><\/div><\/div>/, 'no avatar, handle or chips it does not have');
  assert.doesNotMatch(bareStage, /Message /);
});

test('no ID, revision, client ID or address shows as text on any of the new screens', async () => {
  const screens: View[] = [
    view('connect_agent'),
    view('agent_setup', { companion: companion({ drafted: true, teammate: TEAMMATE, connections: [{ ref: CONNECTION_REF, service: 'Notion', state: 'pending' }], practice: { state: 'running', answered: 1 } }) }),
    { ...view('try'), connectAgentSkipped: true },
    view('complete', { companion: companion({ teammate: TEAMMATE, connections: [{ ref: CONNECTION_REF, service: 'Notion', state: 'connected' }], practice: { state: 'done', answered: 3 } }) }),
    view('agent_setup', { companion: companion({ teammate: APP_LINK_TEAMMATE, practice: { state: 'unavailable' } }) }),
    view('complete', { companion: companion({ teammate: APP_LINK_TEAMMATE, practice: { state: 'unavailable' } }) }),
  ];
  for (const screen of screens) {
    const page = runHarness({ onboarding: screen });
    await flushAsync();
    const stage = panel(page.app.innerHTML);
    const text = visibleText(stage);
    assert.doesNotMatch(text, new RegExp(`${CONNECTION_REF}|A_ORDER|T_ACME|A_CHICKPEA|D0HELLO|1796371295|revision|stage|conn_`), screen.stage);
    // The prompt and the commands are copy text the person pastes; nothing else is an address.
    const withoutCopyText = text.replace(PROMPT, '').replace(/https:\/\/app\.chickpea\.co\/mcp|https:\/\/github\.com\/pejmanjohn\/chickpea-plugin\S*/g, '');
    assert.doesNotMatch(withoutCopyText, /https?:\/\//, screen.stage);
    const asks = screen.stage === 'agent_setup' && (screen.companion?.connections ?? []).some(({ state }) => state === 'pending');
    assert.equal((stage.match(new RegExp(CONNECTION_REF, 'g')) ?? []).length, asks ? 1 : 0, 'the connection is named only in its hidden field');
    if (asks) assert.match(stage, new RegExp(`<input type="hidden" name="connection" value="${CONNECTION_REF}">`));
  }
});

test('the companion\'s pulsing dot stops under reduced motion, and the new rules use Admin\'s narrow breakpoint', () => {
  const styles = adminUiStylesheet();
  const start = styles.indexOf('@media (prefers-reduced-motion: reduce) {\n  .onboarding-confetti');
  const block = styles.slice(start, styles.indexOf('}\n}', start) + 3);
  assert.match(block, /\.check-active::after \{ animation: none; \}/);
  assert.match(block, /\.onboarding-status::before \{ animation: none; \}/);
  assert.match(styles, /\.check-active::after \{ animation: onboarding-waiting/);
  const narrow = styles.slice(styles.indexOf('.onboarding-paths { grid-template-columns: minmax(0, 1fr); margin-top: 22px; }'));
  assert.match(narrow.slice(0, 600), /\.onboarding-panel \.command-box \{ align-items: stretch; flex-direction: column;/);
  for (const rule of ['.alt summary {', '.agent-foot {', '.back-link {', '.onboarding-check-row.is-ask {', '.where-here {', '.agent-card {', '.agent-card .chip {']) {
    assert.ok(styles.includes(rule), rule);
  }
  assert.doesNotMatch(styles, /\.slack-apps-mini|\.btn-github|\.github-connect-mark/, 'the removed steps\' rules are gone');
});
