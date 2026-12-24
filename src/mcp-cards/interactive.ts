import type { z } from 'zod';
import type { FIVE_ZERO_TOOLS } from '../management/mcp-v5/tools.ts';
import { applyHostContext, HostBridge, type CallToolResult } from './bridge.ts';
import { errorOf, httpsUrl, isRecord, POLL_INTERVAL_MS, withHeld } from './card-model.ts';

declare const CARD_VERSION: number;
type Tools = typeof FIVE_ZERO_TOOLS;
export type Data<K extends keyof Tools> = z.output<Tools[K]['output']>;
export type Args<K extends keyof Tools> = z.output<Tools[K]['input']>;
export type Action = () => void | Promise<void>;
type Child = Node | string | undefined | false;

// Dynamic labels, messages and tasks are always text nodes.
export function el<K extends keyof HTMLElementTagNameMap>(tag: K, css: string, ...children: Child[]) {
  const node = document.createElement(tag);
  node.className = css;
  for (const child of children) if (child !== undefined && child !== false) node.append(child);
  return node;
}
export const stack = (...items: Child[]) => el('div', 'stack', ...items);
export const row = (...items: Child[]) => el('div', 'line flow', ...items);
export const actions = (...items: Child[]) => el('div', 'flow', ...items);
export const sub = (text: string) => el('p', 'cp-sub', text);
export const note = (text: string, warn = false) => el('p', warn ? 'note cp-warn' : 'note', text);
export const strong = (text: string) => el('strong', '', text);
export const header = (title: string, subtitle: string, picture: HTMLElement, badge?: string) =>
  el('header', 'flow', picture, stack(el('h1', 'cp-title', title), sub(subtitle)), badge && el('span', 'badge', badge));
export function picture({ name, avatarUrl }: { name: string; avatarUrl?: string | undefined }) {
  const holder = el('span', 'cp-avatar cp-avatar-lg');
  holder.setAttribute('aria-hidden', 'true');
  const initial = () => { holder.textContent = Array.from(name)[0]?.toUpperCase() ?? ''; };
  const url = httpsUrl(avatarUrl);
  if (url) {
    const image = el('img', '');
    image.alt = '';
    image.onerror = initial;
    image.src = url;
    holder.append(image);
  } else initial();
  return holder;
}
export const pause = () => new Promise<void>(resolve => setTimeout(resolve, POLL_INTERVAL_MS));
export class Notice extends Error {}
export function message(error: unknown) {
  return error instanceof Notice ? error.message : 'Chickpea could not verify the result. Refresh before trying again.';
}

function data(result: CallToolResult) {
  const error = errorOf(result);
  if (error) throw new Notice(error);
  if (!isRecord(result.structuredContent)) throw new Notice('This host did not return the card data. Continue in chat.');
  return result.structuredContent;
}

/** One user action at a time, including the versioned reads it depends on. */
export class Panel {
  private readonly root = document.getElementById('card')!;
  private readonly body = el('div', 'stack');
  private readonly status = el('div', 'cp-sub');
  private readonly alert = el('div', 'cp-error');
  private readonly bridge: HostBridge;
  private busy = false;

  constructor(name: string) {
    this.bridge = new HostBridge({ name: 'chickpea-' + name, version: String(CARD_VERSION) });
    this.root.className = 'cp-card interactive';
    this.status.setAttribute('role', 'status');
    this.alert.setAttribute('role', 'alert');
    this.root.replaceChildren(this.body, this.status, this.alert);
    this.progress('Loading…');
  }

  mount<K extends 'show_access_picker' | 'show_agent_setup' | 'show_schedule_preview'>(tool: K, start: (input: Data<K>) => ReturnType<Action>) {
    let mounted = false;
    const cancelled = () => {
      if (mounted) return;
      mounted = true;
      this.progress('This card could not open. Continue in chat.');
    };
    this.bridge.on('ui/notifications/tool-cancelled', cancelled);
    this.bridge.on('ui/notifications/host-context-changed', () => applyHostContext(this.bridge.hostContext));
    this.bridge.on('ui/notifications/tool-result', raw => {
      if (mounted || !isRecord(raw)) return;
      mounted = true;
      void this.act(() => {
        const result = raw as CallToolResult;
        const name = result._meta?.['chickpea/tool'];
        const input = data(result);
        if ((name && name !== tool) || !input.agentId || !input.name) throw new Notice('Open a new card in chat.');
        return start(input as Data<K>);
      });
    });
    this.bridge.connect().then(() => applyHostContext(this.bridge.hostContext), cancelled);
  }

  async call<K extends keyof Tools>(name: K, args: Args<K>): Promise<Data<K>> {
    const result = await this.bridge.callTool(name, args, () => {});
    return data(withHeld(result)) as Data<K>;
  }

  tell(text: string) {
    void this.bridge.updateModelContext(text).catch(() => undefined);
  }

  draw(...children: Child[]) {
    this.body.replaceChildren(...children.filter((item): item is Node | string => item !== undefined && item !== false));
  }

  progress(text: string) {
    this.status.textContent = text;
  }

  async act(action: Action) {
    if (this.busy) return;
    this.busy = true;
    this.alert.textContent = '';
    this.progress('');
    try {
      const work = action();
      if (work) {
        this.body.inert = true;
        if (!this.status.textContent) this.progress('Checking…');
        await work;
      }
    } catch (error) {
      this.alert.textContent = message(error);
    } finally {
      this.body.inert = false;
      this.busy = false;
      this.progress('');
    }
  }

  button(label: string, action: Action, primary = false) {
    const button = el('button', 'btn ' + (primary ? 'cp-btn-primary' : 'cp-btn-secondary'), label);
    button.type = 'button';
    button.onclick = () => { if (button.isConnected) void this.act(action); };
    return button;
  }

  link(label: string, target: string | undefined) {
    const url = httpsUrl(target);
    return url ? this.button(label + ' ↗', async () => {
      try { await this.bridge.openLink(url); }
      catch { throw new Notice('This host could not open the link. Ask for it in chat.'); }
    }) : undefined;
  }
}
