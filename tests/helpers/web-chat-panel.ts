/**
 * The chat panel's script beside the renderer, over the fake DOM and the fake
 * chat routes, with the timers and the Admin host a test drives by hand.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

import { ADMIN_UI_SLACK_RENDER_SCRIPT_PATH, ADMIN_UI_WEB_CHAT_SCRIPT_PATH } from '../../src/admin/ui-assets.ts';
import { FakeChatApi, type FakeResponse } from './web-chat-api.ts';
import { FakeDocument, type FakeElement } from './web-chat-dom.ts';

export const PIPELINE = { id: 'agent_pipeline', name: 'Pipeline', avatar: '' };
/** The waits before each automatic retry of an answer that never arrived. */
export const BACKOFF_MS = [400, 1200, 3600];
/** How long a notice that offers no retry stays. */
export const NOTICE_MS = 5000;

function asset(path: string): string {
  return readFileSync(new URL(`../../assets/${path}`, import.meta.url), 'utf8');
}

interface Panel {
  buttonHtml(agentId: string): string;
  show(agent: typeof PIPELINE | null): void;
}

export async function settle(): Promise<void> {
  for (let turn = 0; turn < 6; turn += 1) await new Promise<void>((resolve) => { setImmediate(resolve); });
}

/**
 * The panel's script beside the renderer, over a fake DOM and the fake chat
 * routes. `admin.render()` does what Admin's render() does to the page: it
 * replaces everything inside #app and tells the panel which Agent is showing.
 */
export function harness(server = new FakeChatApi(PIPELINE.id), search = '') {
  const document = new FakeDocument();
  const app = document.createElement('div');
  document.body.appendChild(app);
  const timers = new Map<number, { run: () => void; ms: number }>();
  const windowListeners: Record<string, () => void> = {};
  const location = { pathname: `/admin/agents/${PIPELINE.id}`, search, hash: '' };
  const addresses: string[] = [];
  const changedAgents: string[] = [];
  let nextTimer = 1;
  let nextClientKey = 1;
  const sandbox = vm.createContext({
    document,
    URL,
    btoa,
    crypto: { randomUUID: () => `client-key-${nextClientKey++}-5d2e8b10` },
    setTimeout(run: () => void, ms: number) {
      timers.set(nextTimer, { run, ms });
      return nextTimer++;
    },
    clearTimeout(id: number) { timers.delete(id); },
    addEventListener(type: string, listener: () => void) { windowListeners[type] = listener; },
    location,
    history: { state: null, replaceState(_state: unknown, _title: string, url: string) { addresses.push(url); } },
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
    document, app, server, admin, timers, changedAgents, find, part, sandbox, addresses,
    toggle: () => document.querySelector('[data-web-chat-toggle]'),
    /** Shows the Agent page, waits for the availability answer, and opens the panel. */
    async open() {
      admin.render();
      await settle();
      find('[data-web-chat-toggle]').dispatch('click');
      await settle();
    },
    /** Shows the Agent page and opens the panel in a body `height` tall whose messages are each `rowHeight` tall. */
    async openSized(height: number, rowHeight: number) {
      admin.render();
      await settle();
      find('[data-web-chat-toggle]').dispatch('click');
      const body = part('body');
      body.clientHeight = height;
      Object.defineProperty(body, 'scrollHeight', { get: () => part('list').children.length * rowHeight });
      await settle();
      return body;
    },
    /** Runs the one timer set for this delay: a retry's backoff, which no poll uses. */
    async after(ms: number) {
      const found = [...timers].filter(([, timer]) => timer.ms === ms);
      assert.equal(found.length, 1, `one timer waits ${ms} ms`);
      timers.delete(found[0]![0]);
      found[0]![1].run();
      await settle();
    },
    /** Lets every automatic retry of the action that is out run and fail. */
    async giveUp() {
      for (const ms of BACKOFF_MS) await this.after(ms);
    },
    async type(text: string, key = 'Enter', shiftKey = false) {
      part('input').value = text;
      part('input').dispatch('input');
      part('input').dispatch('keydown', { key, shiftKey });
      await settle();
    },
    /** Runs the one poll the panel has scheduled, and returns the delay it asked for. */
    async poll() {
      const polls = [...timers].filter(([, timer]) => timer.ms !== NOTICE_MS);
      assert.equal(polls.length, 1, 'the panel keeps exactly one poll scheduled');
      const [[id, timer]] = polls as [[number, { run: () => void; ms: number }]];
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
